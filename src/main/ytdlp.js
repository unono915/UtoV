'use strict';
/**
 * yt-dlp 실행기. 영상 정보 조회와 (구간 지정) 다운로드를 담당한다.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');

const { ytdlpPath, ffmpegDir, jsRuntime } = require('./paths');
const postprocess = require('./postprocess');

const SENT = '@@UTOV@@';
const SENT_PP = '@@UTOVPP@@';

/** 실행 중인 작업들 */
const jobs = new Map();

/* --------------------------------------------------------------- 유틸 */

const nz = (v) => (v === 'NA' || v === '' || v == null ? null : v);
const num = (v) => {
  const n = Number(nz(v));
  return Number.isFinite(n) ? n : null;
};

/**
 * 초 → 파일명에 쓸 수 있는 00-01-30 형태.
 * 밀리초가 있으면 00-01-30.250 처럼 붙여서, 0.5초만 다른 구간끼리도
 * 이름이 겹치지 않게 한다. 정수 초면 예전과 같은 이름이 나온다.
 */
function stamp(sec) {
  const total = Math.max(0, Math.round((Number(sec) || 0) * 1000));
  const s = Math.floor(total / 1000);
  const ms = total % 1000;
  const h = String(Math.floor(s / 3600)).padStart(2, '0');
  const m = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return h + '-' + m + '-' + ss + (ms ? '.' + String(ms).padStart(3, '0') : '');
}

/**
 * 모든 호출에 공통으로 붙는 인자.
 *
 * 유튜브가 429(요청 과다)를 돌려줄 때 곧바로 다시 두드리면 상황이 더 나빠진다.
 * 재시도 간격을 지수적으로 늘려서 물러섰다가 다가가게 한다.
 */
function commonArgs(settings = {}, { safeMode = false, client = null } = {}) {
  const args = [
    '--ignore-config', '--no-playlist', '--no-colors', '--no-warnings',
    '--extractor-retries', '3',
    '--socket-timeout', '20',
    '--retry-sleep', 'extractor:exp=2:60',
  ];
  const ff = ffmpegDir();
  if (ff) args.push('--ffmpeg-location', ff);

  // 유튜브 서명 해독에 필요하다. 없으면 yt-dlp 가 지원 중단 경고를 내고
  // 일부 포맷을 가져오지 못한다.
  const js = jsRuntime();
  if (js) args.push('--js-runtimes', `${js.name}:${js.path}`);

  // 유튜브는 접속 경로(플레이어 클라이언트)마다 제한과 확인 절차가 다르다.
  // 한 쪽이 막히면 다른 쪽은 열려 있는 경우가 많다.
  if (client) args.push('--extractor-args', `youtube:player_client=${client}`);

  // 안전 모드: 요청 사이를 띄워서 속도 제한에 걸리지 않게 한다
  if (safeMode) args.push('--sleep-requests', '1.5');
  return args;
}

/**
 * 막혔을 때 차례로 바꿔 볼 접속 방법.
 *
 * 플레이어 클라이언트를 바꾸는 방법(tv, mweb, web_safari 등)도 시도해 보았으나
 * 실제로 확인해 보니 쓸 수 없었다. tv 는 실패하고, mweb 과 tv_simply 는
 * PO 토큰이 없어 https 포맷을 전부 건너뛰며, ios 는 SABR 실험에 걸린다.
 * mweb 은 포맷 18(360p) 하나만 주어 화질이 오히려 나빠진다.
 * 기본 경로가 가장 좋은 포맷을 주므로, 확인된 것만 남긴다.
 */
const STRATEGIES = [
  { label: '기본' },
  { label: '천천히', safeMode: true },
];

/**
 * 자주 나오는 yt-dlp 오류를 사람이 읽을 수 있는 안내로 바꾼다.
 * 세 번째 값은 화면에서 어떤 조치를 권할지 고르기 위한 코드다.
 * 위에서부터 먼저 맞는 것을 쓰므로 구체적인 것을 앞에 둔다.
 */
const ERROR_TABLE = [
  [/Sign in to confirm|not a bot|cookies are no longer valid/i,
    '유튜브가 사람인지 확인을 요구했습니다. 잠시 뒤 다시 시도해 보세요. 계속 그러면 로그인이 필요한 영상일 수 있습니다.',
    'bot-check'],
  [/Private video/i, '비공개 영상이라 받을 수 없습니다.', 'unavailable'],
  [/members.only|channel.s members/i, '채널 멤버십 전용 영상입니다.', 'unavailable'],
  [/age.?restricted|confirm your age|inappropriate for some users/i,
    '연령 제한 영상이라 로그인 없이는 받을 수 없습니다.',
    'bot-check'],
  [/Video unavailable|This video is not available/i,
    '영상을 찾을 수 없습니다. 삭제되었거나 지역 제한이 걸린 영상일 수 있습니다.', 'unavailable'],
  [/This live event will begin/i, '아직 시작하지 않은 예약 라이브입니다.', 'unavailable'],
  // "rate limit" 같은 넓은 표현은 쓰지 않는다. 경고 줄에도 흔히 섞여 있어
  // 엉뚱한 실패를 속도 제한으로 잘못 분류하게 된다.
  [/HTTP Error 429|Too Many Requests/i,
    '유튜브가 요청 속도를 제한했습니다.',
    'rate-limit'],
  [/Unsupported URL|is not a valid URL/i,
    '지원하지 않는 주소입니다. 유튜브 영상 주소가 맞는지 확인해 주세요.', 'bad-url'],
  [/ffmpeg|ffprobe/i, 'ffmpeg 처리 중 문제가 생겼습니다. 설정에서 도구를 다시 받아 보세요.', 'tools'],
  [/Unable to download|Connection|timed out|getaddrinfo|ssl/i,
    '네트워크 연결에 문제가 있습니다. 인터넷 상태를 확인해 주세요.', 'network'],
];

/**
 * 실패 원인을 분류한다.
 *
 * 분류는 실제 실패를 말하는 줄(ERROR)만 보고 한다. 예전에는 누적된 stderr
 * 전체를 훑었는데, 경고나 ffmpeg 출력에 우연히 걸린 단어가 분류를 가로채면
 * 엉뚱한 안내가 나가고 사용자는 맞지 않는 조치를 반복하게 된다.
 *
 * @returns {{message:string, code:string, raw:string}}
 */
function friendlyError(rawText) {
  const text = (rawText || '').toString();
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const fatal = lines.filter((l) => /^(ERROR\b|yt-dlp: error)/i.test(l));

  // 원인 줄이 있으면 그것만, 없으면 전체를 본다
  const scope = fatal.length ? fatal.join('\n') : text;
  const raw = (fatal.length ? fatal : lines.slice(-8)).join('\n').slice(-2000);

  for (const [re, message, code] of ERROR_TABLE) {
    if (re.test(scope)) return { message, code, raw };
  }

  const last = fatal[fatal.length - 1];
  return {
    message: last ? last.replace(/^ERROR:\s*/i, '') : '알 수 없는 오류가 발생했습니다.',
    code: 'unknown',
    raw,
  };
}

/** friendlyError 결과를 Error 객체로 (코드를 함께 실어 보낸다) */
function toError(rawText) {
  const { message, code, raw } = friendlyError(rawText);
  const err = new Error(message);
  err.utovCode = code;
  err.utovRaw = raw;
  return err;
}

/** 윈도우에서 ffmpeg 같은 자식 프로세스까지 확실히 종료 */
function killTree(child) {
  if (!child || child.killed) return;
  if (process.platform === 'win32') {
    execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  }
}

/* --------------------------------------------------------- 영상 정보 조회 */

function probe(url, settings = {}, opts = {}) {
  return new Promise((resolve, reject) => {
    const args = [...commonArgs(settings, opts), '-J', url];
    const child = spawn(ytdlpPath(), args, { windowsHide: true });

    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      killTree(child);
      reject(new Error('영상 정보를 가져오는 데 시간이 너무 오래 걸립니다.'));
    }, 90000);

    child.stdout.on('data', (d) => {
      out += d;
    });
    child.stderr.on('data', (d) => {
      err += d;
    });

    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error(
        e.code === 'ENOENT'
          ? 'yt-dlp 를 찾을 수 없습니다. 설정에서 도구 준비를 실행해 주세요.'
          : e.message
      ));
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(toError(err || out));
      let info;
      try {
        info = JSON.parse(out);
      } catch {
        return reject(new Error('영상 정보를 해석하지 못했습니다.'));
      }
      resolve(shapeInfo(info));
    });
  });
}

/**
 * 쓸 만한 자막 언어를 추린다.
 *
 * 자동 생성 자막은 150개 넘는 언어로 제공되는데, 그 대부분은 기계 번역이라
 * 수업에 쓸 만하지 않다. 직접 올린 자막과 원어 자동 자막, 그리고 한국어와
 * 영어만 남긴다. 목록을 좁혀야 자막을 여러 번 내려받다 막히는 일이 없다.
 */
function pickSubLangs(info) {
  const manual = Object.keys(info.subtitles || {});
  const auto = Object.keys(info.automatic_captions || {});
  const wanted = (code) => /^(ko|en)(-|$)/i.test(code) || /-orig$/i.test(code);

  const seen = new Set();
  const out = [];
  for (const code of [...manual, ...auto]) {
    if (!wanted(code) || seen.has(code)) continue;
    seen.add(code);
    out.push({ code, manual: manual.includes(code) });
  }
  // 직접 올린 자막을 먼저, 그다음 한국어, 그다음 나머지
  const rank = (s) => (s.manual ? 0 : 10) + (/^ko/i.test(s.code) ? 0 : 1);
  return out.sort((a, b) => rank(a) - rank(b)).slice(0, 6);
}

/**
 * 화질마다 받게 될 원본 크기(바이트). 모르면 null.
 *
 * formatSelector 가 고르는 것을 그대로 따라 한다. 영상은 높이 상한 안에서
 * 가장 큰 H.264(같으면 fps, 비트레이트 순), 소리는 가장 좋은 AAC 다.
 * H.264 가 없는 영상은 무엇을 받을지 미리 알 수 없어 null 로 둔다.
 * yt-dlp 가 주는 filesize 가 없으면 filesize_approx(추정값)를 쓴다.
 */
function estimateSizes(formats) {
  const bytesOf = (f) => Number(f && f.filesize) || Number(f && f.filesize_approx) || null;
  const rate = (f) => Number(f.tbr) || Number(f.abr) || Number(f.vbr) || 0;
  const audioOnly = formats.filter((f) => (!f.vcodec || f.vcodec === 'none') && f.acodec && f.acodec !== 'none');
  const bestOf = (list) => list.slice().sort((a, b) => rate(b) - rate(a))[0] || null;
  const aac = bestOf(audioOnly.filter((f) => /^mp4a/i.test(f.acodec))) || bestOf(audioOnly);
  const m4a = bestOf(audioOnly.filter((f) => f.ext === 'm4a')) || bestOf(audioOnly);
  const avc = formats.filter((f) => /^avc1/i.test(f.vcodec || '') && f.height);

  // 같은 화질이면 yt-dlp 는 HLS(m3u8) 보다 https 조각을 고른다. HLS 쪽은
  // 비트레이트가 더 높게 적혀 있어 비트레이트로만 고르면 엉뚱한 것을 집는다.
  const proto = (f) => (/^https?$/.test(f.protocol || 'https') ? 0 : 1);
  const videoFor = (cap) => {
    const pick = avc
      .filter((f) => !cap || f.height <= cap)
      .sort((a, b) => b.height - a.height || (Number(b.fps) || 0) - (Number(a.fps) || 0)
        || proto(a) - proto(b) || rate(b) - rate(a))[0];
    if (!pick) return null;
    const v = bytesOf(pick);
    // 소리가 같이 든 형식이면 따로 받지 않는다
    const hasAudio = pick.acodec && pick.acodec !== 'none';
    const a = hasAudio ? 0 : bytesOf(aac);
    return v && a != null ? v + a : null;
  };

  const sizes = { best: videoFor(0), audio: bytesOf(m4a) };
  for (const h of [1080, 720, 480, 360]) sizes[h] = videoFor(h);
  return sizes;
}

/** yt-dlp 의 방대한 JSON 에서 화면에 필요한 것만 추린다 */
function shapeInfo(info) {
  const formats = Array.isArray(info.formats) ? info.formats : [];
  const heights = [...new Set(
    formats
      .filter((f) => f.vcodec && f.vcodec !== 'none' && f.height)
      .map((f) => f.height)
  )].sort((a, b) => b - a);

  // 화질별 초당 프레임 수. 구간을 한 프레임씩 옮길 때 쓴다.
  // 같은 영상이라도 1080p 는 60fps, 360p 는 30fps 처럼 다를 수 있다.
  const fpsByHeight = {};
  let fpsBest = null;
  let bestHeight = 0;
  for (const f of formats) {
    const fps = Number(f.fps);
    if (!f.height || !(fps > 0) || !f.vcodec || f.vcodec === 'none') continue;
    fpsByHeight[f.height] = Math.max(fpsByHeight[f.height] || 0, fps);
    // '가장 좋은 화질'은 상한 없이 가장 큰 H.264 를 받는다 (formatSelector).
    // 세로 영상(쇼츠)은 높이가 1920 이라 높이 상한으로 셈하면 틀린다.
    if (/^avc1/i.test(f.vcodec) && (f.height > bestHeight || (f.height === bestHeight && fps > fpsBest))) {
      bestHeight = f.height;
      fpsBest = fps;
    }
  }
  if (fpsBest == null) fpsBest = Math.max(0, ...Object.values(fpsByHeight)) || null;

  const thumb =
    info.thumbnail ||
    (Array.isArray(info.thumbnails) && info.thumbnails.length
      ? info.thumbnails[info.thumbnails.length - 1].url
      : null);

  return {
    id: info.id,
    title: info.title || '제목 없음',
    channel: info.uploader || info.channel || '',
    duration: Number(info.duration) || 0,
    thumbnail: thumb,
    webpageUrl: info.webpage_url || '',
    viewCount: info.view_count ?? null,
    uploadDate: info.upload_date || null,
    isLive: Boolean(info.is_live),
    heights,
    fpsByHeight,
    fpsBest,
    sizes: estimateSizes(formats),
    hasSubtitles: Object.keys(info.subtitles || {}).length > 0,
    hasAutoSubtitles: Object.keys(info.automatic_captions || {}).length > 0,
    // 실제로 있는 자막 언어. 이 중 하나만 골라 받는다.
    subLangs: pickSubLangs(info),
    chapters: Array.isArray(info.chapters)
      ? info.chapters.map((c) => ({
          title: c.title || '',
          start: Number(c.start_time) || 0,
          end: Number(c.end_time) || 0,
        }))
      : [],
  };
}

/* -------------------------------------------------------------- 다운로드 */

/**
 * 받을 화질과 코덱을 고른다.
 *
 * 예전에는 [ext=mp4] 만 걸었는데, 유튜브는 AV1 도 mp4 에 담아 준다.
 * 그래서 확장자는 mp4 인데 내용물이 AV1 인 파일이 나왔고, 윈도우에는
 * AV1 디코더가 기본으로 없어서 "받아지긴 했는데 재생이 안 되는" 파일이
 * 되었다. 소리도 가장 좋은 화질에서는 Opus 가 딸려 왔다.
 *
 * 그래서 어디서나 바로 열리는 H.264 + AAC 를 먼저 찾는다. 유튜브의
 * H.264 는 1080p 까지라, 그 이상은 재생되지 않을 위험을 안고 받기보다
 * 확실히 열리는 1080p 를 주는 편이 낫다. H.264 가 아예 없는 영상에서만
 * 다른 코덱으로 넘어가고, 그때는 받은 뒤 검사에서 알려 준다.
 */
function formatSelector(mode, height) {
  if (mode === 'audio') return 'ba[ext=m4a]/ba/b';

  const cap = height && height !== 'best' ? `[height<=${Number(height)}]` : '';
  return [
    `bv*${cap}[vcodec^=avc1]+ba[acodec^=mp4a]`,
    `bv*${cap}[vcodec^=avc1]+ba`,
    `b${cap}[vcodec^=avc1]`,
    `bv*${cap}+ba[acodec^=mp4a]`,
    `bv*${cap}+ba`,
    `b${cap}`,
    'bv*+ba/b',
  ].join('/');
}

function buildArgs(job, settings, resultFile) {
  const trimming = Boolean(job.trim && job.trim.enabled);
  const safeMode = Boolean(job.safeMode);

  // 안전 모드에서는 한 번에 한 조각씩만, 그것도 사이를 띄워 가며 받는다
  const concurrency = safeMode ? 1 : Number(settings.concurrency) || 3;

  const args = [
    ...commonArgs(settings, { safeMode, client: job.client || null }),
    '--newline',
    '--progress',
    '--no-quiet',
    '--no-simulate',
    '--no-mtime',
    '--windows-filenames',
    '--retries', '10',
    '--retry-sleep', 'http:exp=2:120',
    '--fragment-retries', '10',
    '--retry-sleep', 'fragment:exp=1:60',
    '--concurrent-fragments', String(concurrency),
    '--print-to-file', 'after_move:filepath', resultFile,
    '--progress-template',
    'download:' + SENT +
      '|%(progress.status)s|%(progress.downloaded_bytes)s' +
      '|%(progress.total_bytes,progress.total_bytes_estimate)s' +
      '|%(progress.speed)s|%(progress.eta)s',
    '--progress-template',
    'postprocess:' + SENT_PP + '|%(progress.status)s|%(postprocessor)s',
  ];

  // 안전 모드에서는 각 파일을 받기 전에도 잠깐 쉬어 간다
  if (safeMode) args.push('--sleep-interval', '2', '--max-sleep-interval', '6');

  // 저장 이름 — 구간을 지정했으면 파일명에 남겨서 서로 겹치지 않게.
  // --trim-filenames 는 경로 전체를 자르기 때문에(저장 폴더가 길면 제목이 뭉개진다)
  // 쓰지 않고, 제목 자체를 80자로 제한한다.
  let nameTpl = '%(title).80s';
  if (trimming) nameTpl += ' [' + stamp(job.trim.start) + '~' + stamp(job.trim.end) + ']';
  args.push('-o', path.join(job.outDir, nameTpl + '.%(ext)s'));

  // 포맷
  args.push('-f', formatSelector(job.mode, job.height));
  if (job.mode === 'audio') {
    args.push('-x', '--audio-format', 'mp3', '--audio-quality', '0', '--embed-metadata');
  } else {
    args.push('--merge-output-format', 'mp4');
  }

  // --download-sections 는 네트워크 다운로드까지 ffmpeg 에 넘겨 중간에
  // 멈출 수 있다. yt-dlp 로 원본을 받은 뒤 finishUp 에서 로컬 파일을 자른다.

  // 자막 (영상일 때만 의미가 있다)
  //
  // 예전에는 --sub-langs 'ko.*,en.*' 를 썼는데, 정규식이 ko-orig, ko, en 처럼
  // 여러 트랙에 걸려 자막만 세 번을 연달아 내려받았다. 유튜브의 자막 엔드포인트는
  // 제한이 특히 빡빡해서 세 번째 요청에서 429 가 났고, 그 실패가 영상 다운로드
  // 전체를 무너뜨렸다. 자막을 켜면 받아지지 않던 원인이 이것이다.
  //
  // 그래서 트랙을 하나만 받고, 요청 사이를 띄우고, 자막이 실패해도 영상은
  // 남도록 한다. 대신 exit code 만 믿지 않고 실제 파일이 나왔는지 확인한다.
  if (job.mode !== 'audio' && job.subs && job.subs !== 'none' && job.subLang) {
    args.push(
      '--write-subs', '--write-auto-subs',
      '--sub-langs', job.subLang,
      '--sleep-subtitles', '2',
      '--convert-subs', 'srt',
      '--ignore-errors'
    );
    // 구간을 자를 때는 yt-dlp 가 자막을 넣게 두면 안 된다. 잘라낸 구간에
    // 원본 전체 자막이 원본 시각 그대로 붙어서 엉뚱한 대사가 보인다.
    // 시각을 옮긴 뒤 여기서 직접 넣는다 (postprocess.js).
    if (job.subs === 'embed' && !trimming) args.push('--embed-subs');
  }

  args.push(job.url);
  return args;
}

/**
 * ffmpeg 가 자르거나 합치는 동안 찍는 진행 줄.
 *   frame=  150 fps= 39 q=-1.0 Lsize=  405KiB time=00:00:05.00 bitrate=...
 * yt-dlp 의 진행률과 달리 이 단계는 시간 단위로만 알 수 있다.
 */
const FF_PROGRESS = /(?:^|\s)(?:frame|size)=.*?\btime=(\d+):(\d{2}):(\d{2})(?:\.(\d+))?/;

const PP_LABELS = {
  Merger: '영상과 소리 합치는 중',
  VideoConvertor: '형식 변환 중',
  ExtractAudio: '소리 추출 중',
  EmbedSubtitle: '자막 넣는 중',
  FFmpegMetadata: '정보 기록 중',
  MoveFiles: '저장하는 중',
  ModifyChapters: '구간 다듬는 중',
  SubtitlesConvertor: '자막 변환 중',
};

/**
 * 다운로드를 시작한다.
 * @param {object} job   { url, outDir, mode, height, precise, subs, trim:{enabled,start,end} }
 * @param {object} settings
 * @param {(e:object)=>void} onEvent
 * @returns {string} jobId
 */
function start(job, settings, onEvent) {
  const trimming = Boolean(job.trim && job.trim.enabled);
  const outputKey = JSON.stringify([job.url, path.resolve(job.outDir).toLowerCase(), job.mode,
    trimming ? [stamp(job.trim.start), stamp(job.trim.end)] : null]);
  if ([...jobs.values()].some(state => state.outputKey === outputKey)) {
    throw new Error('같은 영상과 구간의 다운로드가 이미 진행 중입니다. 기존 작업을 완료하거나 취소해 주세요.');
  }
  const jobId = randomUUID();
  const resultFile = path.join(os.tmpdir(), 'utov-' + jobId + '.txt');
  const startedAt = Date.now();

  fs.mkdirSync(job.outDir, { recursive: true });

  // 작업마다 별도 폴더를 써서 원본과 미완성 파일이 사용자 결과물과 섞이지 않는다.
  const workDir = trimming ? fs.mkdtempSync(path.join(job.outDir, '.utov-')) : null;
  const args = buildArgs(workDir ? { ...job, outDir: workDir } : job, settings, resultFile);
  const child = spawn(ytdlpPath(), args, { windowsHide: true });

  const state = {
    child,
    outputKey,
    canceled: false,
    lastFile: null,
    alreadyHave: null,
    stderr: '',
    phaseLabel: null,
  };
  jobs.set(jobId, state);

  const trackChild = child => {
    state.child = child;
    child.once('close', () => { if (state.child === child) state.child = null; });
    if (state.canceled) killTree(child);
  };

  let settled = false;
  const emit = (e) => {
    if (settled) return;
    if (['done', 'error', 'canceled'].includes(e.type)) {
      settled = true;
      jobs.delete(jobId);
      if (workDir) fs.rm(workDir, { recursive: true, force: true }, () => {});
    }
    onEvent(Object.assign({ jobId }, e));
  };
  emit({ type: 'started' });

  const handleLine = (line) => {
    if (!line) return;

    if (line.startsWith(SENT)) {
      const parts = line.split('|');
      const downloaded = num(parts[2]);
      const total = num(parts[3]);
      emit({
        type: 'progress',
        status: nz(parts[1]),
        downloaded,
        total,
        percent: downloaded != null && total ? Math.min(100, (downloaded / total) * 100) : null,
        speed: num(parts[4]),
        eta: num(parts[5]),
      });
      return;
    }

    if (line.startsWith(SENT_PP)) {
      const pp = nz(line.split('|')[2]);
      const label = PP_LABELS[pp] || '마무리 처리 중';
      if (state.phaseLabel !== label) {
        state.phaseLabel = label;
        emit({ type: 'phase', label });
      }
      return;
    }

    // 자르기 / 합치기 단계의 진행 상황
    const ff = line.match(FF_PROGRESS);
    if (ff) {
      const seconds =
        Number(ff[1]) * 3600 + Number(ff[2]) * 60 + Number(ff[3]) + (ff[4] ? Number('0.' + ff[4]) : 0);
      emit({ type: 'cutting', seconds });
      return;
    }

    // 최종 저장 경로를 알아내기 위한 보조 파싱
    let m;
    if ((m = line.match(/^\[download\]\s+(.+?)\s+has already been downloaded/))) {
      state.alreadyHave = m[1].trim();
    } else if ((m = line.match(/^\[Merger\] Merging formats into "(.+)"/))) {
      state.lastFile = m[1];
    } else if ((m = line.match(/^\[(?:ExtractAudio|VideoConvertor)\] Destination: (.+)/))) {
      state.lastFile = m[1];
    } else if ((m = line.match(/^\[download\] Destination: (.+)/))) {
      state.lastFile = m[1];
    }

    emit({ type: 'log', line });
  };

  // ffmpeg 는 진행 줄을 \r 로 덮어쓴다. \n 으로만 나누면 그 단계 내내
  // 한 줄이 계속 길어지기만 하고 진행 상황을 읽을 수 없다.
  const NEWLINE = /\r\n|\r|\n/;

  let outBuf = '';
  child.stdout.on('data', (chunk) => {
    outBuf += chunk.toString();
    const parts = outBuf.split(NEWLINE);
    outBuf = parts.pop();
    for (const l of parts) handleLine(l.trim());
  });

  let errBuf = '';
  child.stderr.on('data', (chunk) => {
    const text = chunk.toString();
    state.stderr += text;
    errBuf += text;
    const parts = errBuf.split(NEWLINE);
    errBuf = parts.pop();
    for (const l of parts) {
      const line = l.trim();
      if (!line) continue;
      // ffmpeg 진행 줄은 stderr 로도 온다
      if (FF_PROGRESS.test(line)) handleLine(line);
      else emit({ type: 'log', line, stderr: true });
    }
  });

  child.on('error', (e) => {
    jobs.delete(jobId);
    emit({
      type: 'error',
      message:
        e.code === 'ENOENT'
          ? 'yt-dlp 를 찾을 수 없습니다. 설정에서 도구 준비를 실행해 주세요.'
          : e.message,
    });
  });

  /**
   * 내려받은 뒤의 마무리. 구간을 잘랐으면 자막 시각을 옮겨 붙이고,
   * 마지막에 파일이 실제로 열리는지 확인한다.
   */
  async function finishUp(filePath, sizeHint) {
    const trimming = Boolean(job.trim && job.trim.enabled);
    const span = trimming ? Number(job.trim.end) - Number(job.trim.start) : null;
    let file = filePath;

    if (trimming) {
      emit({ type: 'phase', label: '내려받기 완료 · 구간 자르는 중' });
      const cutDir = path.join(workDir, 'cut');
      fs.mkdirSync(cutDir);
      const cutFile = path.join(cutDir, path.basename(file));
      await postprocess.trimFile(file, cutFile, job,
        trackChild,
        seconds => emit({ type: 'cutting', seconds }));
      if (state.canceled) return emit({ type: 'canceled' });
      const srt = await postprocess.findSubtitleNextTo(file);
      if (srt) fs.copyFileSync(srt, path.join(cutDir, path.basename(srt)));
      file = cutFile;
    }

    if (trimming && job.mode !== 'audio' && job.subs && job.subs !== 'none') {
      try {
        const srt = await postprocess.findSubtitleNextTo(file);
        if (srt) {
          emit({ type: 'phase', label: '자막 시각 맞추는 중' });
          await postprocess.retimeSrt(srt, Number(job.trim.start), span);
          if (state.canceled) return emit({ type: 'canceled' });
          if (job.subs === 'embed') {
            emit({ type: 'phase', label: '자막 넣는 중' });
            await postprocess.muxSubtitle(file, srt, trackChild);
            fs.rm(srt, { force: true }, () => {});
          }
        }
      } catch (err) {
        // 자막을 못 넣어도 영상은 살린다
        emit({ type: 'log', line: `자막 처리 실패: ${err.message}`, stderr: true });
      }
    }

    if (state.canceled) return emit({ type: 'canceled' });

    emit({ type: 'phase', label: '파일 확인 중' });
    const check = await postprocess.verify(file, { mode: job.mode, expectSeconds: span }, trackChild);
    if (state.canceled) return emit({ type: 'canceled' });

    if (!check.ok) {
      return emit({
        type: 'error',
        message: check.fatal,
        code: 'broken-file',
        raw: friendlyError(state.stderr).raw,
      });
    }

    if (workDir) {
      const srt = await postprocess.findSubtitleNextTo(file);
      if (state.canceled) return emit({ type: 'canceled' });
      // 기존 결과는 덮어쓰지 않는다. COPYFILE_EXCL 로 동시 완료도 안전하게 처리.
      const ext = path.extname(file);
      const base = path.basename(file, ext);
      let destination;
      for (let n = 0; ; n++) {
        destination = path.join(job.outDir, base + (n ? ` (${n})` : '') + ext);
        try { fs.copyFileSync(file, destination, fs.constants.COPYFILE_EXCL); break; }
        catch (err) { if (err.code !== 'EEXIST') throw err; }
      }
      if (srt) {
        try {
          fs.copyFileSync(srt, destination.slice(0, -ext.length) + '.srt', fs.constants.COPYFILE_EXCL);
        } catch (err) { check.warnings.push(`자막 저장 실패: ${err.message}`); }
      }
      file = destination;
    }

    let size = sizeHint;
    try {
      size = fs.statSync(file).size;
    } catch { /* 방금 확인했으므로 무시 */ }

    emit({
      type: 'done',
      file,
      reused: Boolean(state.alreadyHave && !state.lastFile),
      elapsed: Date.now() - startedAt,
      size,
      duration: check.duration,
      codecs: check.codecs,
      warnings: check.warnings,
    });
  }

  child.on('close', (code) => {
    state.child = null;
    if (outBuf.trim()) handleLine(outBuf.trim());

    let finalPath = null;
    try {
      const printed = fs.readFileSync(resultFile, 'utf8').trim().split(/\r?\n/).filter(Boolean);
      if (printed.length) finalPath = printed[printed.length - 1].trim();
    } catch {
      /* 못 읽으면 아래에서 파싱 결과로 대체 */
    }
    fs.rm(resultFile, { force: true }, () => {});
    if (!finalPath) finalPath = state.alreadyHave || state.lastFile;

    if (state.canceled) return emit({ type: 'canceled' });

    // --ignore-errors 를 쓰면 실패해도 0 으로 끝날 수 있다. 종료 코드만 믿지 않고
    // 실제로 파일이 나왔는지 본다. 그래야 "성공했다는데 파일이 없는" 일이 없다.
    let size = null;
    try {
      if (finalPath) size = fs.statSync(finalPath).size;
    } catch {
      finalPath = null;
    }

    if (code === 0 && !finalPath) {
      return emit({
        type: 'error',
        message: '다운로드가 끝났는데 저장된 파일을 찾지 못했습니다.',
        code: 'no-output',
        raw: friendlyError(state.stderr).raw,
        detail: state.stderr.slice(-4000),
      });
    }

    if (code === 0) {
      // 파일이 생겼다고 끝난 것이 아니다. 자막 시각을 맞추고, 실제로
      // 열리는 파일인지 확인한 뒤에야 성공이라고 말한다.
      finishUp(finalPath, size).catch(err => emit(state.canceled
        ? { type: 'canceled' }
        : { type: 'error', message: err.message, code: 'postprocess' }));
    } else {
      const failure = friendlyError(state.stderr);
      emit({
        type: 'error',
        message: failure.message,
        code: failure.code,
        raw: failure.raw,
        tried: { safeMode: Boolean(job.safeMode), client: job.client || null },
        detail: state.stderr.slice(-4000),
      });
    }
  });

  return jobId;
}

function cancel(jobId) {
  const state = jobs.get(jobId);
  if (!state) return false;
  state.canceled = true;
  killTree(state.child);
  return true;
}

function cancelAll() {
  for (const id of [...jobs.keys()]) cancel(id);
}

module.exports = {
  probe, start, cancel, cancelAll, friendlyError, stamp, buildArgs, shapeInfo, STRATEGIES,
};
