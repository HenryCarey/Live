// 生成 5 个频道的直播列表：邹城电视台(2) + 济宁广播电视台(3)
//
// 两个来源，无需鉴权云函数：
//   1. 邹城 2 频道 —— app.litenews.cn orgid=181，动态签名链（约 1 小时有效），必须定时刷新
//   2. 济宁 3 频道 —— srs.jnnews.tv 固定长链（无签名，永不过期），写死，不参与刷新
// 本脚本每 30 分钟运行一次，唯一目的就是刷新邹城签名；济宁每次写入相同的固定地址
// 输出到 m3u/live.m3u，按 group-title 分两组；邹城失败时保留旧文件里的地址
const fs = require('fs');
const path = require('path');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const OUT = path.resolve(__dirname, '..', 'm3u', 'live.m3u');
const TOTAL = 5;
const LOGO_BASE = 'https://gh-proxy.com/https://raw.githubusercontent.com/HenryCarey/Live/refs/heads/main/Logo/';

// 北京时间：显式指定 Asia/Shanghai，不依赖 runner 的本地时区（GitHub runner 是 UTC）
function beijingNow() {
  return new Date().toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai', hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
}

// 生成频道 logo 地址：邹城去掉末尾"频道"二字，济宁按原名
function logoUrl(group, name) {
  const logoName = group === '邹城电视台' ? name.replace(/频道$/, '') : name;
  return LOGO_BASE + logoName + '.png';
}

// 济宁/邹城频道的固定 tvg-id，用于失败时从旧文件回退
const JN_FALLBACK = [
  { id: 'jn_17', name: '济宁综合' },
  { id: 'jn_19', name: '济宁生活' },
  { id: 'jn_20', name: '济宁文旅' },
];
const JN_FALLBACK_OLD = [
  { id: 'jn_6', name: '济宁综合' },
  { id: 'jn_5', name: '济宁生活' },
  { id: 'jn_7', name: '济宁文旅' },
];
const ZC_FALLBACK = [
  { id: 'zc_1', name: '邹城综合频道' },
  { id: 'zc_4', name: '邹城文化生活频道' },
];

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
  // 济宁为写死的固定长链，无需 API 自检；只需确认邹城签名 API 可达
  const tests = [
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

// 校验地址确实返回 m3u8
async function checkStream(url, referer) {
  const r = await fetch(url, { headers: { 'User-Agent': UA, Referer: referer }, signal: AbortSignal.timeout(25000) });
  const body = await r.text();
  if (r.status !== 200 || !body.includes('#EXTM3U')) throw new Error(`自检失败 HTTP ${r.status}`);
}

// 济宁 3 频道：官网 API，长链
// API 偶尔返回旧的大写路径 JTV-1/2/3（JTV-1 已 404），统一规范化为小写 jntv1/2/3
function normalizeJiningUrl(url) {
  return url.replace(/\/video\/JTV-(\d+)\//i, (m, n) => `/video/jntv${n}/`);
}
// 济宁 3 频道为无签名固定长链，直接写死，不再依赖 API
// 原因：GitHub 境外 runner 访问 api.jnnews.tv 经常失败，一旦失败就回退到旧文件的大写 JTV 地址
const JN_STATIC = [
  { id: 'jn_17', name: '济宁综合', url: 'https://srs.jnnews.tv/video/jntv1/index.m3u8' },
  { id: 'jn_19', name: '济宁生活', url: 'https://srs.jnnews.tv/video/jntv2/index.m3u8' },
  { id: 'jn_20', name: '济宁文旅', url: 'https://srs.jnnews.tv/video/jntv3/index.m3u8' },
];
async function getJining() {
  return JN_STATIC.map(x => ({
    id: x.id, name: x.name, group: '济宁广播电视台', url: normalizeJiningUrl(x.url), referer: 'https://www.jnnews.tv/',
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
  const results = [];

  // --- 邹城 2 频道 ---
  try {
    const list = await getZoucheng();
    for (const ch of list) {
      try {
        await checkStream(ch.url, ch.referer);
        console.log(`OK   ${ch.name}  ${ch.url.slice(0, 90)}`);
      } catch (e) {
        // 签名地址本身有效，境外自检失败不作为回退依据，仍写入新签名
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
    for (const f of [...JN_FALLBACK, ...JN_FALLBACK_OLD]) {
      if (old[f.id]) {
        results.push({ id: f.id, name: f.name, group: '济宁广播电视台', url: old[f.id], ok: false });
        console.warn(`  ${f.name} 保留旧地址`);
      }
    }
  }

  const valid = results.filter(r => r.url);
  if (valid.length === 0) throw new Error('所有频道均失败且无旧地址可用，未写入文件');
  if (valid.length < TOTAL) console.warn(`仅 ${valid.length}/${TOTAL} 个频道可用`);

  // 输出顺序：邹城 -> 济宁（组内保持原顺序，Array.sort 稳定）
  const GROUP_ORDER = { '邹城电视台': 0, '济宁广播电视台': 1 };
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
    // 最后一道保险：任何来源的济宁地址都强制小写，杜绝大写 JTV 残留
    const finalUrl = group === '济宁广播电视台' ? normalizeJiningUrl(url) : url;
    m3u += `#EXTINF:-1 tvg-id="${id}" tvg-name="${name}" tvg-logo="${logo}" group-title="${group}",${name}\n${finalUrl}\n`;
  }
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, '\uFEFF' + m3u, 'utf8');
  console.log(`已写入 ${OUT} (${valid.length} 个频道: 邹城2 + 济宁3)`);
})().catch(e => { console.error('致命错误:', e.message); process.exit(1); });
