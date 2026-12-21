// 生成 14 个频道的直播列表：山东广播电视台(9) + 济宁广播电视台(3) + 邹城电视台(2)
//
// 三个来源：
//   1. 山东 9 频道 —— v.iqilu.com 官方鉴权（pulse -> AES -> exchange），签名约 2 小时
//      鉴权流程（来自播放器脚本逆向）：
//        GET  /auth/pulse    -> 得到 aly(a) / mxpx(b) 动态密钥
//        POST /auth/exchange -> AES-128-CBC 加密 {channelMark: cid}，URL 带 t + md5 签名
//      新闻频道特殊：exchange 返回 master playlist，需展开为直连流，否则 PotPlayer 会串流到山东卫视
//   2. 济宁 3 频道 —— api.jnnews.tv 官方 API，返回 srs.jnnews.tv 长链（无签名，稳定）
//   3. 邹城 2 频道 —— app.litenews.cn orgid=181 官方 API，返回带 t/k 签名地址（约 2 小时）
// 输出到 m3u/live.m3u，按 group-title 分三组；单个频道失败时保留该文件里的旧地址
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const IV = Buffer.from('0000000000000000', 'utf8');
const OUT = path.resolve(__dirname, '..', 'm3u', 'live.m3u');
const TOTAL = 14;
const LOGO_BASE = 'https://gh-proxy.com/https://raw.githubusercontent.com/HenryCarey/Live/refs/heads/main/Logo/';

// 北京时间：显式指定 Asia/Shanghai，不依赖 runner 的本地时区（GitHub runner 是 UTC）
function beijingNow() {
  return new Date().toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai', hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
}

// 仓库 Logo 目录里山东频道的命名带"山东"前缀，与 m3u 显示名不同，按真实文件名映射
const SD_LOGO_MAP = {
  '山东卫视': '山东卫视',
  '新闻频道': '山东新闻',
  '齐鲁频道': '山东齐鲁',
  '体育频道': '山东体育休闲',
  '生活频道': '山东生活',
  '综艺频道': '山东综艺',
  '文旅频道': '山东文旅',
  '农科频道': '山东农科',
  '少儿频道': '山东少儿',
};

// 生成频道 logo 地址：山东按仓库真实文件名映射，济宁按原名，邹城去掉末尾"频道"二字
function logoUrl(group, name) {
  let logoName;
  if (group === '山东广播电视台') logoName = SD_LOGO_MAP[name] || name;
  else if (group === '邹城电视台') logoName = name.replace(/频道$/, '');
  else logoName = name;
  return LOGO_BASE + logoName + '.png';
}

// 山东频道 cid 来自各频道页 https://v.iqilu.com/live/{slug}/ 的 _pdCid
const SD_CHANNELS = [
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

// 济宁/邹城频道的固定 tvg-id，用于失败时从旧文件回退
const JN_FALLBACK = [
  { id: 'jn_6', name: '济宁综合' },
  { id: 'jn_5', name: '济宁生活' },
  { id: 'jn_7', name: '济宁文旅' },
];
const ZC_FALLBACK = [
  { id: 'zc_1', name: '邹城综合频道' },
  { id: 'zc_4', name: '邹城文化生活频道' },
];

// 新闻频道模式：direct=展开直连流(推荐) / master=保留 master 地址
const NEWS_MODE = (process.env.NEWS_MODE || 'direct').toLowerCase();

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

// 网络自检：逐个探测关键端点，便于在 Actions 日志里定位失败原因
async function diagnose() {
  console.log('=== 网络自检 ===');
  console.log('运行时间(北京):', beijingNow(), 'Node:', process.version);
  const tests = [
    ['pulse 鉴权', 'https://feiying.litenews.cn/api/v1/auth/pulse', { Referer: 'https://v.iqilu.com/live/sdtv/' }],
    ['山东 CDN', 'https://tstreamlive302.iqilu.com/', {}],
    ['济宁 API', 'https://api.jnnews.tv/peony/v1/oppoz/v1/pc/channel?page_index=1&page_size=500&series=1&platform=app&rid=4', { Referer: 'https://www.jnnews.tv/' }],
    ['济宁 CDN', 'https://srs.jnnews.tv/video/JTV-1/index.m3u8', { Referer: 'https://www.jnnews.tv/' }],
    ['邹城 API', 'https://app.litenews.cn/v1/app/play/tv/live?orgid=181', { Referer: 'https://app.litenews.cn/' }],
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
  if (!body.includes('#EXT-X-STREAM-INF')) return url;
  const line = body.split(/\r?\n/).map(x => x.trim()).find(x => x && !x.startsWith('#'));
  if (!line) throw new Error('master 中找不到媒体流地址');
  return line;
}

// 校验地址确实返回 m3u8
async function checkStream(url, referer) {
  const r = await fetch(url, { headers: { 'User-Agent': UA, Referer: referer }, signal: AbortSignal.timeout(25000) });
  const body = await r.text();
  if (r.status !== 200 || !body.includes('#EXTM3U')) throw new Error(`自检失败 HTTP ${r.status}`);
}

// 济宁 3 频道：官网 API，长链
async function getJining() {
  const url = 'https://api.jnnews.tv/peony/v1/oppoz/v1/pc/channel?page_index=1&page_size=500&series=1&platform=app&rid=4';
  const j = await getJson(url, { Referer: 'https://www.jnnews.tv/' });
  if (j.code !== 0 || !j.data || !Array.isArray(j.data.data)) throw new Error('济宁 API 返回异常: ' + JSON.stringify(j).slice(0, 150));
  return j.data.data.map(x => ({
    id: 'jn_' + x.id, name: x.name, group: '济宁广播电视台', url: x.play_url, referer: 'https://www.jnnews.tv/',
  }));
}

// 邹城 2 频道：litenews 官方 API，签名链
async function getZoucheng() {
  const j = await getJson('https://app.litenews.cn/v1/app/play/tv/live?orgid=181', { Referer: 'https://app.litenews.cn/' });
  if (j.code !== 1 || !Array.isArray(j.data)) throw new Error('邹城 API 返回异常: ' + JSON.stringify(j).slice(0, 150));
  return j.data.map(x => ({
    id: 'zc_' + x.id, name: x.name, group: '邹城电视台', url: x.stream, referer: 'https://app.litenews.cn/',
  }));
}

// 读取旧 m3u，按 tvg-id 索引，便于失败时保留旧值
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

  // --- 山东：取 pulse 动态密钥 ---
  let aly = null, mxpx = null;
  try {
    const pulse = await getJson('https://feiying.litenews.cn/api/v1/auth/pulse', { Referer: 'https://v.iqilu.com/live/sdtv/' });
    if (pulse.code !== 1 || !pulse.data) throw new Error('pulse 返回异常: ' + JSON.stringify(pulse));
    aly = pulse.data.a; mxpx = pulse.data.b;
    console.log(`山东鉴权成功, NEWS_MODE=${NEWS_MODE}`);
  } catch (e) {
    console.error(`山东 pulse 失败: ${e.message}`);
    if (Object.keys(old).length === 0) throw new Error('pulse 失败且无旧地址可用，无法生成');
    console.warn('山东频道将全部沿用旧地址（注意：旧签名可能已过期）');
  }

  const results = [];

  // --- 山东 9 频道（严格自检，失败回退旧值）---
  for (const ch of SD_CHANNELS) {
    try {
      if (!aly) throw new Error('无有效鉴权密钥');
      let url = await exchange(ch.cid, aly, mxpx);
      if (ch.slug === 'ggpd' && NEWS_MODE === 'direct') {
        try { url = await resolveDirect(url); }
        catch (e) { console.warn(`WARN ${ch.name} master 展开失败(${e.message})，保留 exchange 原始地址`); }
      }
      // 关键：GitHub 境外 runner 访问 tstreamlive302 CDN 常被拒，自检失败不能作为回退依据。
      // exchange 已拿到官方签名，即使境外自检不通也必须写入新地址，否则用户拿到的是过期旧签名。
      try {
        await checkStream(url, 'https://v.iqilu.com/');
        console.log(`OK   ${ch.name}  ${url.slice(0, 90)}`);
      } catch (e) {
        console.warn(`WARN ${ch.name} 境外自检未通过(${e.message})，仍写入新签名`);
      }
      const mT = url.match(/[?&](?:t|m)=(\d{10})/);
      const stamp = mT ? new Date(Number(mT[1]) * 1000).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) : '无时间戳';
      console.log(`     签名时间(北京): ${stamp}`);
      results.push({ id: ch.slug, name: ch.name, group: '山东广播电视台', url, ok: true });
    } catch (e) {
      const fallback = old[ch.slug];
      console.warn(`FAIL ${ch.name}: ${e.message}${fallback ? ' (保留旧地址)' : ''}`);
      results.push({ id: ch.slug, name: ch.name, group: '山东广播电视台', url: fallback || '', ok: false });
    }
  }

  // --- 济宁 3 频道 ---
  try {
    const list = await getJining();
    for (const ch of list) {
      try {
        await checkStream(ch.url, ch.referer);
        console.log(`OK   ${ch.name}  ${ch.url.slice(0, 90)}`);
      } catch (e) {
        // 长链本身稳定；自检失败多为境外 runner 网络问题，仍写入官方地址
        console.warn(`WARN ${ch.name} 自检未通过(${e.message})，仍写入官方长链`);
      }
      results.push({ id: ch.id, name: ch.name, group: ch.group, url: ch.url, ok: true });
    }
  } catch (e) {
    console.warn(`FAIL 获取济宁频道: ${e.message}`);
    for (const f of JN_FALLBACK) {
      if (old[f.id]) {
        results.push({ id: f.id, name: f.name, group: '济宁广播电视台', url: old[f.id], ok: false });
        console.warn(`  ${f.name} 保留旧地址`);
      }
    }
  }

  // --- 邹城 2 频道 ---
  try {
    const list = await getZoucheng();
    for (const ch of list) {
      try {
        await checkStream(ch.url, ch.referer);
        console.log(`OK   ${ch.name}  ${ch.url.slice(0, 90)}`);
      } catch (e) {
        // 与山东同理：签名地址本身有效，境外自检失败不作为回退依据，写入新签名
        console.warn(`WARN ${ch.name} 境外自检未通过(${e.message})，仍写入新签名`);
      }
      results.push({ id: ch.id, name: ch.name, group: ch.group, url: ch.url, ok: true });
    }
  } catch (e) {
    console.warn(`FAIL 获取邹城频道: ${e.message}`);
    for (const f of ZC_FALLBACK) {
      if (old[f.id]) {
        results.push({ id: f.id, name: f.name, group: '邹城电视台', url: old[f.id], ok: false });
        console.warn(`  ${f.name} 保留旧地址`);
      }
    }
  }

  const valid = results.filter(r => r.url);
  if (valid.length === 0) throw new Error('所有频道均失败且无旧地址可用，未写入文件');
  if (valid.length < TOTAL) console.warn(`仅 ${valid.length}/${TOTAL} 个频道可用`);

  // 输出顺序：邹城 -> 济宁 -> 山东（组内保持原顺序，Array.sort 稳定）
  const GROUP_ORDER = { '邹城电视台': 0, '济宁广播电视台': 1, '山东广播电视台': 2 };
  valid.sort((a, b) => (GROUP_ORDER[a.group] ?? 9) - (GROUP_ORDER[b.group] ?? 9));

  const nowBJ = beijingNow();
  // 写入 GITHUB_ENV，供 workflow 的 commit message 复用同一时间
  if (process.env.GITHUB_ENV) {
    fs.appendFileSync(process.env.GITHUB_ENV, `BEIJING_TIME=${nowBJ}\n`);
  }

  let m3u = '#EXTM3U\n';
  m3u += `#EXTINF:-1 tvg-id="" tvg-name="直播源" group-title="更新时间",生成于 ${nowBJ} 北京时间\n#\n`;
  for (const { id, name, group, url } of valid) {
    const logo = logoUrl(group, name);
    m3u += `#EXTINF:-1 tvg-id="${id}" tvg-name="${name}" tvg-logo="${logo}" group-title="${group}",${name}\n${url}\n`;
  }
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, '\uFEFF' + m3u, 'utf8');
  console.log(`已写入 ${OUT} (${valid.length} 个频道: 邹城2 + 济宁3 + 山东9)`);
})().catch(e => { console.error('致命错误:', e.message); process.exit(1); });
