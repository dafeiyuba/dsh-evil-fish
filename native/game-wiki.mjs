const games = {
  eu4: {name:'欧陆风云4', names:/欧陆风云(?:4|iv|四)|欧陆(?:4|四)|欧4|欧四|\beu4\b|europa universalis (?:4|iv)\b/u,
    bars:new Set(['欧陆风云','eu4','europauniversalis4','europauniversalisiv']), hosts:new Set(['eu4cn.win','www.eu4cn.com','eu4.paradoxwikis.com'])},
  eu5: {name:'欧陆风云5', names:/欧陆风云\s*(?:5|v|五)|欧陆(?:5|五)|欧5|欧五|\beu5\b|europa universalis (?:5|v)\b/u,
    bars:new Set(['eu5','europauniversalis5','europauniversalisv']), hosts:new Set(['eu5.paradoxwikis.com','paradoxpedia.com'])},
  stellaris: {name:'群星', names:/群星|\bstellaris\b/u, bars:new Set(['stellaris']), hosts:new Set(['wikiwiki.jp','qunxing.huijiwiki.com','stellaris.paradoxwikis.com'])},
  hoi4: {name:'钢铁雄心4', names:/钢铁雄心(?:4|iv|四)?|钢4|钢四|\bhoi4\b|hearts of iron (?:4|iv)\b/u,
    bars:new Set(['hoi4','heartsofiron4','heartsofironiv']), hosts:new Set(['cooderatom.github.io','hoi4.paradoxwikis.com','hoi4data.paradoxwiki.org'])},
}
export const GAME_WIKI_IDS=Object.freeze(Object.keys(games))
const releaseSources={
  hoi4:{app:'394360',paradox:/^\/forum\/threads\/hearts-of-iron-iv-/u},
  eu5:{app:'3450310',paradox:/^\/forum\/threads\/europa-universalis-v-/u},
  stellaris:{app:'281990',paradox:/^\/media\/press-releases\/paradox-interactive\/[^/]+-stellaris\/?$/u},
}
const clean = text => text.normalize('NFKC').trim().toLowerCase()
const topic = text => clean(text).replace(/[\s_]+/gu,' ')
const words = text => [...text.matchAll(/[\p{Script=Han}]{2,}|[\p{Script=Hiragana}\p{Script=Katakana}]{2,}|[a-z][a-z0-9.-]{1,}|\d+(?:\.\d+)+/gu)].map(match=>match[0])

export function identifyGameWiki(query, bar='') {
  let forum=bar
  try { forum=decodeURIComponent(forum) } catch {}
  forum=clean(forum).replace(/吧$/u,'').replace(/\s+/gu,'')
  const named=GAME_WIKI_IDS.filter(id=>games[id].names.test(clean(query)))
  if(named.length) return named
  return GAME_WIKI_IDS.filter(id=>games[id].bars.has(forum)||games[id].names.test(forum))
}

function validateUrl(raw,game) {
  try {
    const url=new URL(raw)
    if(url.protocol!=='https:'||url.username||url.password||url.port||!games[game].hosts.has(url.hostname)) return null
    if(url.hostname==='cooderatom.github.io'&&!url.pathname.startsWith('/hoi4-zh-wiki/'))return null
    if(url.hostname==='wikiwiki.jp'&&!url.pathname.startsWith('/stellaris/'))return null
    if(url.hostname==='paradoxpedia.com'&&!url.pathname.startsWith('/zh-hans/eu5/'))return null
    return url.href
  } catch { return null }
}

function releaseUrl(raw,game){
  try {
    const url=new URL(raw),source=releaseSources[game]
    if(!source||url.protocol!=='https:'||url.username||url.password||url.port)return null
    if(url.hostname==='store.steampowered.com'&&url.pathname.startsWith('/news/app/'+source.app+'/view/')&&/^\d+$/u.test(url.pathname.split('/').at(-1)))return url.href
    const host=game==='stellaris'?'www.paradoxinteractive.com':'forum.paradoxplaza.com'
    return url.hostname===host&&source.paradox.test(url.pathname)?url.href:null
  } catch { return null }
}

function scoreName(name, query, tokens) {
  if(name.length<2)return 0
  if(name===query)return 100
  if(query.includes(name))return 24+Math.min(28,name.length*4)
  if(tokens.includes(name))return 24
  return tokens.reduce((score,token)=>{
    if(name.includes(token))return score+Math.min(18,token.length*3)
    if(!/\p{Script=Han}/u.test(token))return score
    const pairs=new Set()
    for(let at=0;at+1<token.length;at++)pairs.add(token.slice(at,at+2))
    return score+[...pairs].filter(pair=>name.includes(pair)).length*2
  },0)
}

export class NativeGameWiki {
  constructor(store) {
    this.store=store
    this.catalogs=new Map()
    this.revision=store.db.prepare('SELECT revision FROM documents WHERE id=? AND type=?')
  }

  catalog(game) {
    const id='game-wiki:'+game
    const revision=this.revision.get(id,'game_wiki_catalog')?.revision
    if(revision===undefined){this.catalogs.delete(game);return null}
    const cached=this.catalogs.get(game)
    if(cached?.revision===revision)return cached
    const document=this.store.getDocument(id)
    if(document?.type!=='game_wiki_catalog'||document.value.game!==game)return null
    const release=document.value.stable_release
    const stable_release=release&&release.checked_at>=release.published_at&&releaseUrl(release.url,game)?release:null
    const entries=document.value.entries.filter(row=>validateUrl(row.url,game)).map(row=>({
      row:{...row,indexed_at:row.indexed_at??document.value.captured_at},
      names:[...new Set([row.title,...(row.aliases??[])].map(topic))]
    }))
    const catalog={revision:document.revision,entries,stable_release}
    this.catalogs.set(game,catalog)
    return catalog
  }

  release(game){
    const stable=this.catalog(game)?.stable_release
    return stable?{...stable,game,game_name:games[game].name}:null
  }

  search({query,game_ids,limit=5}={}) {
    const matches=[]
    for(const game of game_ids??identifyGameWiki(query)){
      const rules=games[game]
      if(!rules)continue
      const text=topic(query).replace(rules.names,' ').trim()
      const tokens=[...new Set(words(text))]
      if(!tokens.length)continue
      for(const {row,names} of this.catalog(game)?.entries??[]){
        const score=Math.max(...names.map(name=>scoreName(name,text,tokens)))
        if(score<4)continue
        matches.push({row,game,score})
      }
    }
    matches.sort((a,b)=>b.score-a.score||(Date.parse(b.row.updated)||0)-(Date.parse(a.row.updated)||0)
      ||Number(b.row.language==='zh')-Number(a.row.language==='zh')
      ||a.row.title.length-b.row.title.length||a.row.title.localeCompare(b.row.title)||a.row.url.localeCompare(b.row.url))
    return matches.slice(0,limit).map(({row,game})=>({...row,game,game_name:games[game].name}))
  }
}
