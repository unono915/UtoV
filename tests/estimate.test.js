'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { formatSize, sizeFor, sizeNote } = require('../src/renderer/estimate.js');

const MB = 1024 * 1024;

test('sizes read like Explorer', () => {
  assert.equal(formatSize(340 * MB), '340MB');
  assert.equal(formatSize(0.2 * MB), '1MB');
  assert.equal(formatSize(1536 * MB), '1.5GB');
  assert.equal(formatSize(2048 * MB), '2GB');
  assert.equal(formatSize(null), null);
  assert.equal(formatSize(0), null);
});

test('the note says how much is fetched and how much is kept', () => {
  // 40분 강연에서 2분 10초
  assert.equal(sizeNote({ bytes: 340 * MB, duration: 2400, start: 600, end: 730 }),
    '원본 약 340MB를 받은 뒤 2분 10초 구간(전체의 5%)을 저장합니다.');
  assert.equal(sizeNote({ bytes: 340 * MB, duration: 2400, start: 0, end: 2400 }),
    '원본 약 340MB를 받아 전체를 저장합니다.');
  assert.equal(sizeNote({ bytes: 2048 * MB, duration: 7200, start: 0, end: 30 }),
    '원본 약 2GB를 받은 뒤 30초 구간(전체의 1% 미만)을 저장합니다.');
  assert.equal(sizeNote({ bytes: 10 * MB, duration: 4000, start: 0, end: 3600.4 }),
    '원본 약 10MB를 받은 뒤 1시간 구간(전체의 90%)을 저장합니다.');
  assert.equal(sizeNote({ bytes: 10 * MB, duration: 10, start: 1.2, end: 1.5 }),
    '원본 약 10MB를 받은 뒤 1초 미만 구간(전체의 3%)을 저장합니다.');
});

test('the note is hidden when the size or length is unknown', () => {
  assert.equal(sizeNote({ bytes: null, duration: 2400, start: 0, end: 100 }), null);
  assert.equal(sizeNote({ bytes: 340 * MB, duration: 0, start: 0, end: 0 }), null);
});

test('size follows the chosen mode and quality', () => {
  const info = { sizes: { best: 300, 720: 120, 360: null, audio: 9 } };
  assert.equal(sizeFor(info, 'video', 'best'), 300);
  assert.equal(sizeFor(info, 'video', '720'), 120);
  assert.equal(sizeFor(info, 'video', '360'), null);
  assert.equal(sizeFor(info, 'audio', '720'), 9);
  assert.equal(sizeFor({}, 'video', 'best'), null);
});
