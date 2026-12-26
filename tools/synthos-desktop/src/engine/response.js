'use strict';

// Never let a provider override memory limits by omitting Content-Length.
async function responseText(response, maxBytes) {
  const excessive = () => new Error('返回内容过大，请缩小范围后重试');
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    throw excessive();
  }
  if (!response.body) return '';
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > maxBytes) throw excessive();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

module.exports = { responseText };
