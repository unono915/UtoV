'use strict';
/*
 * 받기 전에 보여 주는 "원본 약 ○○MB" 안내.
 *
 * 구간을 골라도 원본 전체를 받은 뒤 자르므로(1.3.3 부터), 긴 강연에서 2분만
 * 필요해도 받는 양은 원본만큼이다. 그 양을 미리 알려 준다. 크기는 yt-dlp 가
 * 알려 준 값이라 실제와 조금 다를 수 있고, 값이 없으면 아무것도 보여 주지 않는다.
 *
 * 브라우저에서는 window.UtovEstimate 로, 테스트에서는 require 로 쓴다.
 */
(function (root) {
  /** 바이트 → "약 340MB" 의 숫자 부분. 탐색기처럼 1024 단위로 센다. */
  function formatSize(bytes) {
    const mb = Number(bytes) / (1024 * 1024);
    if (!(mb > 0)) return null;
    if (mb >= 1024) return `${(mb / 1024).toFixed(1).replace(/\.0$/, '')}GB`;
    return `${Math.max(1, Math.round(mb))}MB`;
  }

  /** 초 → "2분 10초". 1초가 안 되면 "1초 미만". */
  function spoken(sec) {
    const s = Math.round(Number(sec) || 0);
    if (s < 1) return '1초 미만';
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const ss = s % 60;
    const parts = [];
    if (h) parts.push(`${h}시간`);
    if (m) parts.push(`${m}분`);
    if (ss || !parts.length) parts.push(`${ss}초`);
    return parts.join(' ');
  }

  /**
   * 고른 형식·화질로 받게 될 원본 크기(바이트). 모르면 null.
   * @param {{sizes?: Record<string, number|null>}} info
   * @param {'video'|'audio'} mode
   * @param {string} quality  'best' 또는 '720' 같은 높이 상한
   */
  function sizeFor(info, mode, quality) {
    const sizes = (info && info.sizes) || {};
    const v = sizes[mode === 'audio' ? 'audio' : String(quality || 'best')];
    return Number(v) > 0 ? Number(v) : null;
  }

  /**
   * 안내 문장. 크기나 길이를 모르면 null (문구를 숨긴다).
   * @param {{bytes: number|null, duration: number, start: number, end: number}} p
   */
  function sizeNote({ bytes, duration, start, end }) {
    const size = formatSize(bytes);
    const dur = Number(duration);
    if (!size || !(dur > 0)) return null;
    const len = Math.max(0, Number(end) - Number(start));
    const whole = start <= 0.01 && end >= dur - 0.01;
    if (whole) return `원본 약 ${size}를 받아 전체를 저장합니다.`;
    const pct = (len / dur) * 100;
    const share = pct < 1 ? '1% 미만' : `${Math.min(100, Math.round(pct))}%`;
    return `원본 약 ${size}를 받은 뒤 ${spoken(len)} 구간(전체의 ${share})을 저장합니다.`;
  }

  const api = { formatSize, sizeFor, sizeNote };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.UtovEstimate = api;
})(typeof window !== 'undefined' ? window : globalThis);
