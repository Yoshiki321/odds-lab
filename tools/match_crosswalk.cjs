/**
 * tools/match_crosswalk.cjs — 跨源赛事唯一映射引擎（竞彩 / 开云 / 懂球帝 / 澳客 / Understat）
 *
 * 对齐铁律：
 *  1) 开赛绝对时间差 <= 30 分钟
 *  2) 主客队名同时命中（支持统一别名库与归一化去空格/全半角）
 *  3) 必须唯一命中（cand.length === 1）；出现多候选歧义直接拒绝并标记 ambiguous，绝不猜第一条
 */
"use strict";
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const DEFAULT_STORE = path.join(ROOT, "data", "experiment_survival_100", "crosswalk.json");
const MAX_KICKOFF_DIFF_MS = 30 * 60_000;

/** 统一高频中英文别名组（同组内任两词等价） */
const ALIAS_GROUPS = [
  ["曼城", "曼彻斯特城", "manchester city", "man city"],
  ["曼联", "曼彻斯特联", "manchester united", "man utd"],
  ["阿森纳", "阿仙奴", "arsenal"],
  ["利物浦", "liverpool"],
  ["切尔西", "车路士", "chelsea"],
  ["热刺", "托特纳姆热刺", "tottenham", "tottenham hotspur"],
  ["纽卡斯尔", "纽卡斯尔联", "newcastle", "newcastle united"],
  ["皇马", "皇家马德里", "real madrid"],
  ["巴萨", "巴塞罗那", "barcelona"],
  ["马竞", "马德里竞技", "atletico madrid"],
  ["拜仁", "拜仁慕尼黑", "bayern munich"],
  ["多特", "多特蒙德", "borussia dortmund"],
  ["莱红牛", "rb莱比锡", "莱比锡红牛", "rb leipzig"],
  ["巴黎", "巴黎圣日耳曼", "大巴黎", "psg", "paris saint-germain", "paris saint germain"],
  ["国米", "国际米兰", "inter", "inter milan"],
  ["尤文", "尤文图斯", "juventus"],
  ["ac米兰", "米兰", "ac milan"],
  ["那不勒斯", "napoli"],
  ["萨巴赫", "沙巴巴库"],
  ["德尔瓦耶", "山谷独立"],
  // 英超/西甲/意甲/德甲/法甲扩展
  ["维拉", "阿斯顿维拉", "aston villa"],
  ["布莱顿", "布赖顿", "brighton", "brighton and hove albion"],
  ["西汉姆", "西汉姆联", "west ham", "west ham united"],
  ["狼队", "wolverhampton", "wolverhampton wanderers", "wolves"],
  ["水晶宫", "crystal palace"],
  ["富勒姆", "fulham"],
  ["布伦特福德", "brentford"],
  ["伯恩茅斯", "bournemouth", "afc bournemouth"],
  ["诺丁汉森林", "森林", "nottingham forest"],
  ["埃弗顿", "everton"],
  ["塞维利亚", "sevilla"],
  ["皇家社会", "real sociedad"],
  ["比利亚雷亚尔", "黄潜", "villarreal"],
  ["毕尔巴鄂", "毕尔巴鄂竞技", "athletic bilbao", "athletic club"],
  ["贝蒂斯", "皇家贝蒂斯", "real betis"],
  ["罗马", "as roma", "roma"],
  ["拉齐奥", "lazio"],
  ["亚特兰大", "atalanta"],
  ["佛罗伦萨", "fiorentina"],
  ["博洛尼亚", "bologna"],
  ["勒沃库森", "药厂", "bayer leverkusen"],
  ["法兰克福", "eintracht frankfurt"],
  ["斯图加特", "vfb stuttgart", "stuttgart"],
  ["马赛", "marseille", "olympique de marseille"],
  ["摩纳哥", "monaco", "as monaco"],
  ["里尔", "lille", "losc lille"],
  ["里昂", "lyon", "olympique lyonnais"],
  // 2026-27 五大联赛及英冠高频补全（避免跨庄对齐漏扫）
  ["伊普斯维奇", "伊普斯威奇", "ipswich", "ipswich town"],
  ["考文垂", "coventry", "coventry city"],
  ["桑德兰", "sunderland", "sunderland afc"],
  ["赫尔城", "胡尔城", "hull", "hull city"],
  ["利兹联", "列斯联", "leeds", "leeds united"],
  ["伯恩利", "burnley"],
  ["莱斯特城", "莱切斯特城", "leicester", "leicester city"],
  ["南安普顿", "修咸顿", "southampton"],
  ["谢菲尔德联", "谢菲联", "sheffield united", "sheffield utd"],
  ["都灵", "torino", "torino fc"],
  ["威尼斯", "venezia", "venezia fc"],
  ["弗罗西诺内", "弗洛西诺内", "frosinone", "frosinone calcio"],
  ["热那亚", "genoa", "genoa cfc"],
  ["卡利亚里", "cagliari", "cagliari calcio"],
  ["蒙扎", "monza", "ac monza"],
  ["科莫", "como", "como 1907"],
  ["帕尔马", "parma", "parma calcio"],
  ["萨索洛", "sassuolo", "us sassuolo"],
  ["莱切", "lecce", "us lecce"],
  ["乌迪内斯", "udinese", "udinese calcio"],
  ["恩波利", "empoli", "empoli fc"],
  ["维罗纳", "hellas verona", "verona"],
  ["瓦伦西亚", "巴伦西亚", "valencia", "valencia cf"],
  ["莱万特", "levante", "levante ud"],
  ["塞尔塔", "维戈塞尔塔", "celta", "celta vigo", "rc celta"],
  ["西班牙人", "espanyol", "rcd espanyol"],
  ["赫塔费", "赫塔菲", "getafe", "getafe cf"],
  ["巴列卡诺", "巴列卡诺闪电", "rayo vallecano"],
  ["奥萨苏纳", "ca osasuna", "osasuna"],
  ["阿拉维斯", "alaves", "deportivo alaves"],
  ["赫罗纳", "吉罗纳", "girona", "girona fc"],
  ["马略卡", "马洛卡", "mallorca", "rcd mallorca"],
  ["拉斯帕尔马斯", "las palmas", "ud las palmas"],
  ["莱加内斯", "leganes", "cd leganes"],
  ["巴拉多利德", "real valladolid", "valladolid"],
  ["埃尔切", "elche", "elche cf"],
  ["马拉加", "malaga", "malaga cf"],
  ["拉科鲁尼亚", "deportivo la coruna", "deportivo"],
  ["桑坦德竞技", "real racing club de santander", "racing santander"],
  ["布雷斯特", "brest", "stade brestois", "stade brestois 29"],
  ["尼斯", "nice", "ogc nice"],
  ["雷恩", "rennes", "stade rennais"],
  ["朗斯", "rc lens", "lens"],
  ["斯特拉斯堡", "strasbourg", "rc strasbourg"],
  ["图卢兹", "toulouse", "toulouse fc"],
  ["欧塞尔", "auxerre", "aj auxerre"],
  ["昂热", "angers", "angers sco"],
  ["勒阿弗尔", "le havre", "le havre ac"],
  ["洛里昂", "lorient", "fc lorient"],
  ["南特", "nantes", "fc nantes"],
  ["兰斯", "reims", "stade de reims"],
  ["圣埃蒂安", "saint-etienne", "as saint-etienne"],
  ["蒙彼利埃", "montpellier", "montpellier hsc"],
  ["巴黎fc", "paris fc"],
  ["特鲁瓦", "troyes", "estac troyes"],
  ["勒芒", "le mans", "le mans fc"],
  ["弗赖堡", "sc freiburg", "freiburg"],
  ["沃尔夫斯堡", "狼堡", "vfl wolfsburg", "wolfsburg"],
  ["美因茨", "mainz", "mainz 05", "fsv mainz 05"],
  ["奥格斯堡", "augsburg", "fc augsburg"],
  ["柏林联合", "union berlin", "1. fc union berlin"],
  ["不莱梅", "云达不莱梅", "werder bremen", "bremen"],
  ["霍芬海姆", "hoffenheim", "tsg hoffenheim"],
  ["门兴", "门兴格拉德巴赫", "borussia monchengladbach", "monchengladbach"],
  ["波鸿", "bochum", "vfl bochum"],
  ["海登海姆", "heidenheim", "1. fc heidenheim"],
  ["圣保利", "st. pauli", "fc st. pauli"],
  ["基尔", "荷尔斯泰因基尔", "holstein kiel"],
  ["科隆", "fc koln", "1. fc koln", "cologne"],
  ["汉堡", "hamburger sv", "hamburg"],
  // NBA 全部 30 支球队（中英文映射）
  ["老鹰", "亚特兰大老鹰", "atlanta hawks", "hawks"],
  ["凯尔特人", "波士顿凯尔特人", "boston celtics", "celtics"],
  ["篮网", "布鲁克林篮网", "brooklyn nets", "nets"],
  ["黄蜂", "夏洛特黄蜂", "charlotte hornets", "hornets"],
  ["公牛", "芝加哥公牛", "chicago bulls", "bulls"],
  ["骑士", "克利夫兰骑士", "cleveland cavaliers", "cavaliers"],
  ["独行侠", "达拉斯独行侠", "小牛", "dallas mavericks", "mavericks"],
  ["掘金", "丹佛掘金", "denver nuggets", "nuggets"],
  ["活塞", "底特律活塞", "detroit pistons", "pistons"],
  ["勇士", "金州勇士", "golden state warriors", "warriors"],
  ["火箭", "休斯顿火箭", "休斯敦火箭", "houston rockets", "rockets"],
  ["步行者", "印第安纳步行者", "indiana pacers", "pacers"],
  ["快船", "洛杉矶快船", "la clippers", "los angeles clippers", "clippers"],
  ["湖人", "洛杉矶湖人", "la lakers", "los angeles lakers", "lakers"],
  ["灰熊", "孟菲斯灰熊", "memphis grizzlies", "grizzlies"],
  ["热火", "迈阿密热火", "miami heat", "heat"],
  ["雄鹿", "密尔沃基雄鹿", "milwaukee bucks", "bucks"],
  ["森林狼", "明尼苏达森林狼", "minnesota timberwolves", "timberwolves"],
  ["鹈鹕", "新奥尔良鹈鹕", "new orleans pelicans", "pelicans"],
  ["尼克斯", "纽约尼克斯", "new york knicks", "knicks"],
  ["雷霆", "俄克拉荷马城雷霆", "俄克拉荷马雷霆", "oklahoma city thunder", "thunder"],
  ["魔术", "奥兰多魔术", "orlando magic", "magic"],
  ["76人", "费城76人", "philadelphia 76ers", "76ers"],
  ["太阳", "菲尼克斯太阳", "phoenix suns", "suns"],
  ["开拓者", "波特兰开拓者", "portland trail blazers", "trail blazers"],
  ["国王", "萨克拉门托国王", "sacramento kings", "kings"],
  ["马刺", "圣安东尼奥马刺", "san antonio spurs", "spurs"],
  ["猛龙", "多伦多猛龙", "toronto raptors", "raptors"],
  ["爵士", "犹他爵士", "utah jazz", "jazz"],
  ["奇才", "华盛顿奇才", "washington wizards", "wizards"],
];

const ALIAS_MAP = new Map();
ALIAS_GROUPS.forEach((grp, idx) => {
  for (const name of grp) ALIAS_MAP.set(normName(name), idx);
});

function normName(s) {
  return String(s || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/g, "")
    .replace(/[·•\.\-_'’`]/g, "")
    .replace(/(足球俱乐部|fc|cf|sc|ac|afc|bc)$/i, "");
}

function squad(name) {
  const s = String(name || "").normalize("NFKC").toLowerCase();
  const age = s.match(/u[ -]?(\d{2})(?!\d)/)?.[1] || "";
  const women = /女足|女子|女队|女$|\b(?:women(?:'s)?|ladies|femenino|w)\b/.test(s);
  const reserve = /预备|b队|\b(?:reserves?|b|ii)\s*$/.test(s);
  return [women, reserve, age, /青年|youth/.test(s)].join("/");
}

function teamMatch(a, b) {
  if (squad(a) !== squad(b)) return false;
  const na = normName(a);
  const nb = normName(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const ga = ALIAS_MAP.get(na);
  const gb = ALIAS_MAP.get(nb);
  if (ga !== undefined && ga === gb) return true;
  // 仅当长度 >= 3 时允许严格前缀/包含匹配，且拒绝 U19/U21/B队 跨梯队误配
  const youthRe = /(u\d{2}|青年|预备|女足|b队|ii)$/i;
  if (youthRe.test(na) !== youthRe.test(nb)) return false;
  if (na.length >= 3 && nb.length >= 3 && (na.includes(nb) || nb.includes(na))) return true;
  return false;
}

/**
 * 将 target（如开云/懂球帝单场）与 candidates（竞彩/基准场次列表）做严格唯一匹配
 * @returns {{ status: 'matched'|'unmatched'|'ambiguous', match: object|null, candidatesCount: number }}
 */
function alignMatch(target, candidates) {
  const tKo = Number(target.kickoffMs);
  if (!Number.isFinite(tKo)) return { status: "unmatched", match: null, candidatesCount: 0 };
  const hits = [];
  for (const c of candidates || []) {
    if (target.sport && c.sport && target.sport !== c.sport) continue;
    if (target.league && c.league && squad(target.league) !== squad(c.league)) continue;
    const cKo = Number(c.kickoffMs);
    if (!Number.isFinite(cKo)) continue;
    if (Math.abs(cKo - tKo) > MAX_KICKOFF_DIFF_MS) continue;
    if (teamMatch(target.home, c.home) && teamMatch(target.away, c.away)) {
      hits.push(c);
    }
  }
  if (hits.length === 1) return { status: "matched", match: hits[0], candidatesCount: 1 };
  if (hits.length > 1) return { status: "ambiguous", match: null, candidatesCount: hits.length };
  return { status: "unmatched", match: null, candidatesCount: 0 };
}

function buildCanonicalId(kickoffMs, home, away) {
  const day = new Date(kickoffMs).toISOString().slice(0, 10);
  return `${day}_${normName(home)}_vs_${normName(away)}`;
}

function loadCrosswalk(file = DEFAULT_STORE) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch { return { version: "crosswalk-v1", updatedAt: null, items: {} }; }
}

function saveCrosswalk(cw, file = DEFAULT_STORE) {
  cw.updatedAt = new Date().toISOString();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(cw, null, 2), "utf8");
  fs.renameSync(tmp, file);
}

module.exports = {
  normName,
  teamMatch,
  alignMatch,
  buildCanonicalId,
  loadCrosswalk,
  saveCrosswalk,
  MAX_KICKOFF_DIFF_MS,
};
