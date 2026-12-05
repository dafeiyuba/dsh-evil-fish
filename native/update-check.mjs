import {createHash} from 'node:crypto'
import {lstat,mkdir,mkdtemp,open,rm} from 'node:fs/promises'
import {dirname,isAbsolute,join} from 'node:path'
import packageInfo from '../package.json' with {type:'json'}

const PACKAGE_NAME='dsh-companion-unified'
export const COMPANION_REPOSITORY='https://github.com/goj177/dsh-companion-unified'
const endpoint='https://api.github.com/repos/goj177/dsh-companion-unified/releases/latest'
const failure=message=>Object.assign(new Error(message),{httpStatus:502})
const conflict=message=>Object.assign(new Error(message),{httpStatus:409})
const ASSET_DIGEST=/^sha256:([0-9a-f]{64})$/
const MAX_PACKAGE_BYTES=16*1024*1024
const ASSET_HOSTS=new Set(['release-assets.githubusercontent.com','objects.githubusercontent.com'])
const MIN_HOST_INSTALL='0.2.2-rc.5'
const assetName=version=>PACKAGE_NAME+'-'+version+'.tgz'
const CALENDAR_VERSION=/^(\d{4})\.(\d{2})\.(\d{2})\.(\d{3})$/

const versionText=input=>typeof input==='string'&&input.length<=160?input.trim().replace(/^v/i,''):''
function semverOf(input){
  const text=versionText(input),match=/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(text)
  if(!match)return null
  const pre=match[4]?.split('.')??[]
  if(pre.some(part=>/^\d+$/.test(part)&&part.length>1&&part[0]==='0'))return null
  return {text,parts:match.slice(1,4).map(BigInt),pre}
}

function calendarVersion(year,month,day,sequence){
  if(year<1000||year>9999||month<1||month>12||day<1||day>new Date(Date.UTC(year,month,0)).getUTCDate()||sequence<1||sequence>999)return null
  // The date and revision share npm's patch field while keeping their order.
  const patch=day*1000+sequence
  return {display:[year,String(month).padStart(2,'0'),String(day).padStart(2,'0'),String(sequence).padStart(3,'0')].join('.'),
    packageVersion:`${year}.${month}.${patch}`,parts:[BigInt(year),BigInt(month),BigInt(patch)],pre:[]}
}

function versionOf(input){
  const text=versionText(input),calendar=CALENDAR_VERSION.exec(text)
  if(calendar)return calendarVersion(...calendar.slice(1).map(Number))
  const semver=semverOf(text)
  if(!semver)return null
  if(/^\d{4}\.\d+\.\d+$/.test(text)){
    const [year,month,patch]=semver.parts.map(Number)
    return calendarVersion(year,month,Math.floor(patch/1000),patch%1000)
  }
  return {display:text,packageVersion:text,parts:semver.parts,pre:semver.pre}
}

export function companionDisplayVersion(manifest){
  const installed=versionOf(manifest?.version)
  if(!installed||installed.packageVersion!==manifest.version)return null
  if(manifest.releaseVersion===undefined)return installed.display
  if(typeof manifest.releaseVersion!=='string'||!CALENDAR_VERSION.test(manifest.releaseVersion))return null
  const declared=versionOf(manifest.releaseVersion)
  return declared?.display===manifest.releaseVersion&&declared.packageVersion===installed.packageVersion?declared.display:null
}

function compareVersions(a,b){
  if(!a||!b)throw failure('版本号无法识别，暂时无法判断是否有更新')
  for(let i=0;i<3;i++)if(a.parts[i]!==b.parts[i])return a.parts[i]>b.parts[i]?1:-1
  if(!a.pre.length||!b.pre.length)return a.pre.length===b.pre.length?0:a.pre.length?-1:1
  for(let i=0;i<Math.max(a.pre.length,b.pre.length);i++){
    const x=a.pre[i],y=b.pre[i];if(x===y)continue
    if(x===undefined||y===undefined)return x===undefined?-1:1
    const nx=/^\d+$/.test(x),ny=/^\d+$/.test(y)
    if(nx&&ny)return BigInt(x)>BigInt(y)?1:-1
    if(nx!==ny)return nx?-1:1
    return x>y?1:-1
  }
  return 0
}
export const compareUpdateVersions=(left,right)=>compareVersions(versionOf(left),versionOf(right))

function releaseAssets(tag,version){
  return [...new Set([version.display,version.packageVersion])].map(value=>{
    const name=assetName(value)
    return {name,url:COMPANION_REPOSITORY+'/releases/download/'+tag+'/'+encodeURIComponent(name)}
  })
}
async function releaseJson(response){
  const maximum=262144,reader=response.body?.getReader()
  if(!reader)throw failure('GitHub 返回的版本信息无法读取')
  const parts=[];let size=0
  try{for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>maximum)throw failure('GitHub 返回的版本信息过大');parts.push(value)}}
  catch(error){await reader.cancel().catch(()=>{});throw error}
  try{return JSON.parse(Buffer.concat(parts).toString('utf8'))}catch{throw failure('GitHub 返回的版本信息无法识别')}
}

/** Fetch releases only on an explicit local owner action. */
export class NativeUpdateChecker{
  constructor({fetcher=globalThis.fetch,now=Date.now,current_version=companionDisplayVersion(packageInfo)??packageInfo.version,cache_ms=60000,timeout_ms=8000}={}){
    this.fetcher=fetcher;this.now=now;this.current_version=versionOf(current_version)?.display??current_version;this.cache_ms=cache_ms;this.timeout_ms=timeout_ms;this.last=null;this.inflight=null
  }
  status(){return {current_version:this.current_version,repository_url:COMPANION_REPOSITORY,last_result:this.last?structuredClone(this.last):null}}
  async check({fresh=false}={}){
    if(this.inflight){
      if(!fresh)return this.inflight
      await this.inflight.catch(()=>{})
      if(this.inflight)return this.inflight
    }
    if(!fresh&&this.last&&this.now()-this.last.checked_at>=0&&this.now()-this.last.checked_at<this.cache_ms)return {...structuredClone(this.last),cached:true}
    this.inflight=this._check().then(result=>{this.last=result;return structuredClone(result)}).finally(()=>{this.inflight=null})
    return this.inflight
  }
  async _check(){
    let response
    try{response=await this.fetcher(endpoint,{method:'GET',headers:{Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28','User-Agent':'dsh-companion-unified'},credentials:'omit',redirect:'error',cache:'no-store',signal:AbortSignal.timeout(this.timeout_ms)})}
    catch{throw failure('暂时无法连接 GitHub，请稍后重试')}
    const base={current_version:this.current_version,repository_url:COMPANION_REPOSITORY,checked_at:this.now(),cached:false}
    if(response.status===404)return {...base,status:'unreleased',latest_version:null,release_url:COMPANION_REPOSITORY+'/releases',download_url:null,installable:false}
    if(response.status===403||response.status===429)throw failure('GitHub 检查次数受限，请稍后重试')
    if(!response.ok)throw failure('GitHub 暂时无法提供版本信息，请稍后重试')
    let release
    try{release=await releaseJson(response)}catch(error){if(error.httpStatus)throw error;throw failure('GitHub 版本信息读取未完成，请稍后重试')}
    const latest=versionOf(release?.tag_name)
    if(!latest||release.draft!==false||release.prerelease!==false)throw failure('GitHub 最新正式版本信息无法识别')
    const relation=compareUpdateVersions(this.current_version,latest.display),tag=encodeURIComponent(release.tag_name)
    const candidates=Array.isArray(release.assets)?releaseAssets(tag,latest).map(({name,url})=>
      release.assets.find(row=>row?.name===name&&row.state==='uploaded'&&row.browser_download_url===url)).filter(Boolean):[]
    const asset=candidates.find(validAsset)??candidates[0]
    const installable=relation<0&&validAsset(asset)
    return {...base,status:relation<0?'available':relation===0?'current':'local_ahead',latest_version:latest.display,
      release_url:COMPANION_REPOSITORY+'/releases/tag/'+tag,download_url:relation<0&&asset?asset.browser_download_url:null,installable,
      ...(installable?{digest:asset.digest,size:asset.size}:{})}
  }
}

function validAsset(asset){
  return typeof asset?.digest==='string'&&ASSET_DIGEST.test(asset.digest)&&Number.isSafeInteger(asset.size)&&asset.size>0&&asset.size<=MAX_PACKAGE_BYTES
}

async function packageResponse(release,fetcher,signal){
  const packageUrl=new URL(release.download_url)
  const tagUrl=new URL(release.release_url)
  const tag=tagUrl.pathname.split('/').at(-1)
  const version=versionOf(decodeURIComponent(tag))
  if(!version||version.display!==release.latest_version||tagUrl.href!==COMPANION_REPOSITORY+'/releases/tag/'+tag||
    !releaseAssets(tag,version).some(({url})=>url===packageUrl.href))throw failure('安装包来源无法确认')
  let url=packageUrl
  for(let attempt=0;attempt<4;attempt++){
    const response=await fetcher(url.href,{method:'GET',credentials:'omit',redirect:'manual',cache:'no-store',signal})
    if(![301,302,303,307,308].includes(response.status)){
      if(response.status!==200||!response.body)throw failure('GitHub 安装包下载失败')
      return response
    }
    const location=response.headers.get('location')
    await response.body?.cancel().catch(()=>{})
    if(!location)break
    url=new URL(location,url)
    if(url.protocol!=='https:'||url.port||url.username||url.password||url.hash||!ASSET_HOSTS.has(url.hostname))break
  }
  throw failure('GitHub 安装包重定向来源无法确认')
}

async function verifiedArchive(root,release,fetcher,timeoutMs){
  if(!validAsset(release)||!isAbsolute(root))throw failure('未找到可校验的安装包')
  let directory,reader,file
  try{
    await mkdir(root,{recursive:true,mode:0o700})
    const stat=await lstat(root)
    if(!stat.isDirectory()||process.platform!=='win32'&&((stat.mode&0o077)!==0||stat.uid!==process.getuid()))throw failure('无法打开专用升级缓存')
    directory=await mkdtemp(join(root,'release-'))
    const archive=join(directory,assetName(release.latest_version))
    const response=await packageResponse(release,fetcher,AbortSignal.timeout(timeoutMs))
    reader=response.body.getReader()
    const contentLength=response.headers.get('content-length')
    if(contentLength!==null&&contentLength!==String(release.size))throw failure('安装包大小与 GitHub 发布记录不一致')
    file=await open(archive,'wx',0o600)
    const hash=createHash('sha256')
    let size=0
    for(;;){
      const {done,value}=await reader.read();if(done)break
      size+=value.byteLength
      if(size>release.size)throw failure('安装包大小与 GitHub 发布记录不一致')
      hash.update(value)
      await file.writeFile(value)
    }
    if(size!==release.size)throw failure('安装包大小与 GitHub 发布记录不一致')
    if('sha256:'+hash.digest('hex')!==release.digest)throw failure('安装包 SHA-256 校验失败')
    await file.sync()
    await file.close()
    return archive
  }catch(error){
    await reader?.cancel().catch(()=>{})
    await file?.close().catch(()=>{})
    if(directory)await rm(directory,{recursive:true,force:true}).catch(()=>{})
    throw error.httpStatus?error:failure('下载安装包失败，请稍后重试')
  }
}

async function managerBundle(manager){
  if(typeof manager?.installBundle!=='function'||typeof manager.listBundles!=='function')return null
  let timer
  try{
    const bundles=await Promise.race([manager.listBundles(),new Promise(resolve=>{timer=setTimeout(()=>resolve(null),2500)})])
    if(!Array.isArray(bundles))return null
    // The exact-package `expected` contract is verified on this host release.
    const hostVersion=semverOf(bundles.find(row=>row?.name==='@deepseek-ai/dsh-base')?.version)
    if(!hostVersion||compareVersions(hostVersion,semverOf(MIN_HOST_INSTALL))<0)return null
    return bundles.find(row=>row?.name===PACKAGE_NAME)??null
  }catch{return null}finally{clearTimeout(timer)}
}

function managed(bundle){
  return bundle?.installed===true&&bundle.official===false&&bundle.availability==='profile'&&
    typeof bundle.enabled==='boolean'&&!bundle.error&&typeof bundle.version==='string'&&versionOf(bundle.version)?.packageVersion===bundle.version
}

/** Replace this exact profile package through the host manager. Downloaded archives stay reachable by its saved file: spec. */
export class NativeUpdateInstaller{
  constructor({checker,manager,archive_root,fetcher=checker.fetcher,download_timeout_ms=30_000}={}){
    Object.assign(this,{checker,manager,archive_root,fetcher,download_timeout_ms})
    this.pending=null
    this.last=null
    this.inventory=null
    this.unconfirmedApplication=null
  }

  state(status,targetVersion,message){
    return {status,current_version:this.checker.current_version,...(targetVersion?{target_version:targetVersion}:{}),...(message?{message}:{})}
  }

  bundle(manager,refresh){
    if(refresh||!this.inventory||this.inventory.manager!==manager||this.inventory.until<=Date.now()){
      this.inventory={manager,until:Date.now()+15_000,value:managerBundle(manager)}
    }
    return this.inventory.value
  }

  restartStatus(version){
    if(this.last?.status==='unconfirmed'&&(version!==this.last.target_version||version===this.unconfirmedApplication))return this.last
    return this.state('restart_required',version,'新版已安装，重启 DSH 后生效')
  }

  async status({refresh=false}={}){
    if(this.pending)return this.state('installing',this.pending.version)
    const bundle=await this.bundle(this.manager(),refresh)
    if(this.pending)return this.state('installing',this.pending.version)
    if(!managed(bundle))return this.last?.status==='unconfirmed'?this.last:this.state('unavailable',null,'DSH 当前配置没有可原位升级的欧鲸鲸安装')
    const installed=versionOf(bundle.version).display,relation=compareUpdateVersions(installed,this.checker.current_version)
    if(relation>0)return this.restartStatus(installed)
    if(relation<0)return this.state('unconfirmed',installed,'DSH 运行版本与安装记录不一致，请先核对插件状态')
    if(this.last?.status==='failed'||this.last?.status==='unconfirmed')return this.last
    return this.state('ready')
  }

  install(expectedVersion){
    const expected=versionOf(expectedVersion)
    if(!expected||expected.display!==expectedVersion)throw conflict('请重新检查更新并选择有效的新版本')
    if(this.pending){
      if(this.pending.version===expectedVersion)return this.pending.result
      throw conflict('已有另一个版本正在安装')
    }
    const result=this.installVersion(expectedVersion).then(state=>{this.last=state;return state})
      .finally(()=>{this.pending=null})
    this.pending={version:expectedVersion,result}
    return result
  }

  async installVersion(version){
    const manager=this.manager()
    const before=await this.bundle(manager,true)
    if(!managed(before))return this.state('unavailable',null,'DSH 当前配置没有可原位升级的欧鲸鲸安装')
    const installed=versionOf(before.version).display,relation=compareUpdateVersions(installed,this.checker.current_version)
    if(relation>0)return this.restartStatus(installed)
    if(relation<0)return this.state('unconfirmed',installed,'DSH 运行版本与安装记录不一致，请先核对插件状态')
    const release=await this.checker.check({fresh:true})
    if(release.status!=='available'||release.latest_version!==version)throw conflict('最新可安装版本已变化，请重新检查更新')
    if(!release.installable)throw failure('GitHub 发布未提供可校验的完整安装包')
    const packageVersion=versionOf(version).packageVersion
    const archive=await verifiedArchive(this.archive_root,release,this.fetcher,this.download_timeout_ms)
    const updateManager=this.manager()
    const prepared=await this.bundle(updateManager,true)
    if(!managed(prepared)||prepared.version!==before.version||prepared.enabled!==before.enabled){
      // This operation has not shared its unique archive with the host yet.
      await rm(dirname(archive),{recursive:true,force:true}).catch(()=>{})
      throw conflict('下载期间 DSH 插件版本或启用状态已变化，请刷新后重试')
    }
    let result
    try{
      result=await updateManager.installBundle(archive,{enabled:prepared.enabled,saveExact:true,expected:{name:PACKAGE_NAME,version:packageVersion}})
    }catch{
      // A lost reply is reconciled against the same current-profile package inventory.
    }
    const after=await this.bundle(updateManager,true)
    this.unconfirmedApplication=result&&!['applied','restart-required'].includes(result.application)?version:null
    if(managed(after)&&after.version===packageVersion&&!this.unconfirmedApplication)
      return this.state('restart_required',version,'新版已安装，重启 DSH 后生效')
    if(managed(after)&&after.version===before.version&&['failed','cancelled'].includes(result?.application))
      return this.state('failed',version,'DSH 未安装新版，当前版本可继续使用')
    return this.state('unconfirmed',version,'无法确认升级结果，请先核对 DSH 插件状态')
  }
}
