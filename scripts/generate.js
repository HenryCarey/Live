// 从 v.iqilu.com 官方鉴权接口获取 9 个频道的直播地址，生成 m3u/live.m3u
//
// 鉴权流程（来自 v.iqilu.com 播放器脚本逆向）：
//   1. GET  /api/v1/auth/pulse      -> 得到 aly(a) / mxpx(b) 两个动态密钥
//   2. POST /api/v1/auth/exchange   -> AES-128-CBC 加密 {channelMark: cid} 作为 body
//                                      URL 参数 t=时间戳, s=md5(cid+t+mxpx)
//   3. 解密响应 -> 得到带签名的 m3u8 地址
//
// 新闻频道特殊：exchange 返回的是 master playlist，需展开为其中的直连媒体流，
// 否则 PotPlayer 可能跟随跳转到错误内容（山东卫视）。
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const IV = Buffer.from('0000000000000000', 'utf8');
const OUT = path.resolve(__dirname, '..', 'm3u', 'live.m3u');

// 频道 cid 来自各频道页 https://v.iqilu.com/live/{slug}/ 的 _pdCid
const CHANNELS = [
  { name: '山东卫视', slug: 'sdtv', cid: '24581' },
  { name: '新闻频道', slug: 'ggpd', cid: '24602' },
  { name: '齐鲁频道', slug: 'qlpd', cid: '24584' },
  { name: '体育频道', slug: 'typd', cid: '24587' },
  { name: '生活频道', slug: 'shpd', cid: '24596' },
  { name: '综艺频道', slug: 'zypd', cid: '24593' },
  { name: '文旅频道', slug: 'yspd', cid: '24590' },
  { name: '农科频道', slug: 'nkpd', cid: '24599' },
  { name: '少儿频道', slug: 'sepd', cid: '24605' },
];

// 若设置为 master，则新闻频道保留 master playlist 地址（不做展开）
// master 模式不依赖 100ycdn 的 wsSession 参数，但 PotPlayer 跟随跳转时可能串流
const NEWS_MODE = (process.env.NEWS_MODE || 'direct').toLowerCase(); // direct | master

const md5 = s => crypto.createHash('md5').update(s).digest('hex');
function enc(plain, key) {
  const c = crypto.createCipheriv('aes-128-cbc', Buffer.from(key, 'utf8'), IV);
  return Buffer.concat([c.update(plain, 'utf8'), c.final()]).toString('base64');
}
function dec(b64, key) {
  const d = crypto.createDecipheriv('aes-128-cbc', Buffer.from(key, 'utf8'), IV);
  return Buffer.concat([d.update(Buffer.from(b64, 'base64')), d.final()]).toString('utf8');
}
async function getJson(url, headers = {}) {
  const r = await fetch(url, { headers: { 'User-Agent': UA, ...headers }, signal: AbortSignal.timeout(25000) });
  const text = await r.text();
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url} | 响应片段: ${text.slice(0, 150)}`);
  try { return JSON.parse(text); }
  catch (e) { throw new Error(`JSON 解析失败 ${url} | 响应片段: ${text.slice(0, 150)}`); }
}

// 网络自检：逐个探测关键端点，输出状态，便于在 Actions 日志里定位
async function diagnose() {
  console.log('=== 网络自检 ===');
  console.log('运行时间:', new Date().toISOString(), 'Node:', process.version);
  const tests = [
    ['pulse 鉴权', 'https://feiying.litenews.cn/api/v1/auth/pulse', { Referer: 'https://v.iqilu.com/live/sdtv/' }],
    ['频道主页', 'https://v.iqilu.com/live/sdtv/', {}],
    ['CDN 节点', 'https://tstreamlive302.iqilu.com/', {}],
  ];
  for (const [name, url, headers] of tests) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': UA, ...headers }, signal: AbortSignal.timeout(20000) });
      console.log(`[自检] ${name}: HTTP ${r.status}`);
    } catch (e) {
      console.log(`[自检] ${name}: 失败 -> ${e.message}`);
    }
  }
  console.log('=== 自检结束 ===');
}

async function exchange(cid, aly, mxpx) {
  const t = Date.now();
  const s = md5(cid + t + mxpx);
  const body = enc(JSON.stringify({ channelMark: cid }), aly);
  const r = await fetch(`https://feiying.litenews.cn/api/v1/auth/exchange?t=${t}&s=${s}`, {
    method: 'POST',
    headers: { 'User-Agent': UA, 'Content-Type': 'text/plain', Origin: 'https://v.iqilu.com', Referer: 'https://v.iqilu.com/' },
    body,
    signal: AbortSignal.timeout(25000),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`exchange HTTP ${r.status} | 响应片段: ${text.slice(0, 150)}`);
  let j;
  try { j = JSON.parse(dec(text, aly)); }
  catch (e) { throw new Error(`exchange 解密失败 | 响应片段: ${text.slice(0, 150)}`); }
  if (j.code !== 1 || !j.data) throw new Error('exchange 失败: ' + JSON.stringify(j));
  return typeof j.data === 'string' ? j.data : j.data.url;
}

// 展开 master playlist 为直连媒体流 URL
async function resolveDirect(url) {
  const r = await fetch(url, { headers: { 'User-Agent': UA, Referer: 'https://v.iqilu.com/' }, signal: AbortSignal.timeout(25000) });
  if (r.status !== 200) throw new Error('master HTTP ' + r.status);
  const body = await r.text();
  if (!body.includes('#EXT-X-STREAM-INF')) return url; // 已经是媒体流
  const line = body.split(/\r?\n/).map(x => x.trim()).find(x => x && !x.startsWith('#'));
  if (!line) throw new Error('master 中找不到媒体流地址');
  return line;
}

// 读取旧的 m3u，按 tvg-id 索引，便于失败时保留旧值
function readOld() {
  const map = {};
  if (!fs.existsSync(OUT)) return map;
  const lines = fs.readFileSync(OUT, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/tvg-id="([^"]+)"/);
    if (m && lines[i + 1] && /^https?:\/\//.test(lines[i + 1])) map[m[1]] = lines[i + 1].trim();
  }
  return map;
}

(async () => {
  const old = readOld();
  await diagnose();

  let aly = null, mxpx = null;
  try {
    const pulse = await getJson('https://feiying.litenews.cn/api/v1/auth/pulse', { Referer: 'https://v.iqilu.com/live/sdtv/' });
    if (pulse.code !== 1 || !pulse.data) throw new Error('pulse 返回异常: ' + JSON.stringify(pulse));
    aly = pulse.data.a; mxpx = pulse.data.b;
    console.log(`鉴权成功, NEWS_MODE=${NEWS_MODE}`);
  } catch (e) {
    console.error(`pulse 失败: ${e.message}`);
    if (Object.keys(old).length === 0) throw new Error('pulse 失败且无旧地址可用，无法生成');
    console.warn('将全部沿用旧地址（注意：旧签名可能已过期）');
  }

  const results = [];
  for (const ch of CHANNELS) {
    try {
      if (!aly) throw new Error('无有效鉴权密钥');
      let url = await exchange(ch.cid, aly, mxpx);
      if (ch.slug === 'ggpd' && NEWS_MODE === 'direct') url = await resolveDirect(url);
      // 连通性自检
      const check = await fetch(url, { headers: { 'User-Agent': UA, Referer: 'https://v.iqilu.com/' }, signal: AbortSignal.timeout(25000) });
      const body = await check.text();
      if (check.status !== 200 || !body.includes('#EXTM3U')) throw new Error(`自检失败 HTTP ${check.status}`);
      console.log(`OK   ${ch.name}  ${url.slice(0, 90)}`);
      results.push({ ch, url, ok: true });
    } catch (e) {
      const fallback = old[ch.slug];
      console.warn(`FAIL ${ch.name}: ${e.message}${fallback ? ' (保留旧地址)' : ''}`);
      results.push({ ch, url: fallback || '', ok: false });
    }
  }

  const valid = results.filter(r => r.url);
  if (valid.length === 0) throw new Error('所有频道均失败且无旧地址可用，未写入文件');
  if (valid.length < CHANNELS.length) console.warn(`仅 ${valid.length}/${CHANNELS.length} 个频道可用`);

  let m3u = '#EXTM3U\n';
  m3u += `#EXTINF:-1 tvg-id="" tvg-name="山东广播电视台" group-title="更新时间",生成于 ${new Date().toISOString()}\n#\n`;
  for (const { ch, url } of valid) {
    m3u += `#EXTINF:-1 tvg-id="${ch.slug}" tvg-name="${ch.name}" group-title="山东广播电视台",${ch.name}\n${url}\n`;
  }
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, '\uFEFF' + m3u, 'utf8'); // BOM 防中文乱码
  console.log(`已写入 ${OUT} (${valid.length} 个频道)`);
})().catch(e => { console.error('致命错误:', e.message); process.exit(1); });
