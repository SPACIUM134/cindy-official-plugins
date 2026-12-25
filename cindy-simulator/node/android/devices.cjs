'use strict';
const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os'),net=require('node:net');
const {spawn}=require('node:child_process');
const {randomUUID}=require('node:crypto');
const {rpc}=require('./grpc.cjs');
const {commandBudget}=require('../budget.cjs');
const UUID=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const fail=(code,message,execution='not_executed')=>Object.assign(Error(message),{code,execution});
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const softwareModes=new Set(['software','swiftshader','swiftshader_indirect','swangle','lavapipe']);
const processErrors=new Set(['ENOENT','EACCES','EPERM','EMFILE','ENFILE','ENOMEM','EAGAIN','ENOSPC','EIO','EBUSY','EINVAL','ENOTDIR','EISDIR','EROFS','EADDRINUSE','EADDRNOTAVAIL']);
const signals=new Set(['SIGTERM','SIGKILL','SIGINT','SIGSEGV','SIGABRT','SIGILL','SIGBUS','SIGFPE','SIGHUP','SIGTRAP']);

// stdout 和 stderr 共用日志。只提取已知标记，不能把路径、令牌或异常文本带进回执。
async function readBootLog(d){
  let handle;
  try{
    handle=await fs.open(path.join(d.directory,'emulator.log'),'r');
    const size=256*1024,{buffer,bytesRead}=await handle.read(Buffer.alloc(size),0,size,0);
    if(!bytesRead)return {status:'empty'};
    const text=buffer.subarray(0,bytesRead).toString('utf8');
    const summary={status:'read'};
    const modes=new Set();
    for(const match of text.matchAll(/(?:^|\s)gles_mode_selected:(\S*)/g)){
      // 末尾被截断的令牌不能按合法前缀识别。
      const mode=match[1];
      if((bytesRead===size&&match.index+match[0].length===text.length)||!(mode==='host'||softwareModes.has(mode))){
        summary.status='unknown_mode';break;
      }
      modes.add(mode);
    }
    if(modes.size>1)summary.status='conflicting_modes';
    if(summary.status==='read'&&modes.size===1)summary.rendererMode=[...modes][0];
    const severity=/^[ \t]*(PANIC|FATAL|ERROR)[ \t]*(?:\||:)/m.exec(text)?.[1];
    if(severity)summary.severity=severity;
    return summary;
  }catch{return {status:'unavailable'};}
  finally{try{await handle?.close();}catch{/* 诊断失败不能改变启动结果。 */}}
}
async function renderer(d){
  const {rendererMode}=await readBootLog(d);
  return rendererMode?{rendererMode,renderer:rendererMode==='host'?'gpu':'software'}:{rendererMode:'unknown'};
}
function eventLabel(attempt,zh){
  if(attempt.stopRequested)return zh?'收到停止请求':'stop requested';
  if(attempt.exitCode!=null)return (zh?'退出码 ':'exit code ')+attempt.exitCode;
  if(attempt.signal)return attempt.signal;
  if(attempt.processError)return zh?'进程错误':'process error';
  return zh?'进程已停止':'process stopped';
}
function bootDiagnostics(attempts,locale,rendererMode){
  // 子进程可在返回后退出。快照只包含本次请求结束前已观察到的事件。
  const result={attempts:attempts.map(a=>({...a})),retried:attempts.length===2};
  const [first,retry]=attempts;
  if(!retry)return result;
  const zh=locale==='zh-CN',reason=eventLabel(first,zh);
  result.notice=zh?`首次以 host 启动未完成（${reason}），已用 ${retry.requestedMode} 重试一次。`
    :`The first start with host did not finish (${reason}). Retried once with ${retry.requestedMode}.`;
  if(rendererMode){
    if(rendererMode==='unknown')result.notice+=zh?'设备已就绪，实际渲染器未知。':' Device ready. The renderer is unknown.';
    else result.notice+=zh?`设备已就绪，日志显示渲染器为 ${rendererMode}。`:` Device ready. The log reports ${rendererMode}.`;
  }
  return result;
}
// Failed tool calls reach the Agent as code + message only. Add just the
// whitelisted log markers, never repeat the attempt or retry explanation.
function logHint({log},index,zh){
  if(!log)return '';
  const label=zh?(index?'重试日志':'首轮日志'):(index?'Retry log':'First log');
  const marks=[log.severity,log.rendererMode&&(zh?'渲染模式 ':'renderer mode ')+log.rendererMode].filter(Boolean);
  const detail=marks.join(zh?'，':', ')||(log.status==='unavailable'?(zh?'不可用':'unavailable'):(zh?'无可用标记':'no recognized markers'));
  return zh?`${label}（${detail}）。`:`${label} (${detail}).`;
}
function bootFailure(error,stage,attempts,{_locale:locale,_agent}){
  const diagnostics={...bootDiagnostics(attempts,locale),stage};
  const code=processErrors.has(error.code)||['ANDROID_BOOT_FAILED','ANDROID_BOOT_TIMEOUT','DEVICE_DISCOVERY_UNCONFIRMED'].includes(error.code)?error.code:'ANDROID_BOOT_FAILED';
  const zh=locale==='zh-CN',last=attempts.at(-1);
  const steps=zh?{config:'读写配置',sdk:'检查 SDK',adb:'准备 ADB',port:'分配端口',log:'打开日志',spawn:'创建进程',close_log:'关闭日志',
    discovery:'查找设备',waiting_for_android:'等待系统就绪',adb_status:'查询系统状态'}:{};
  const step=steps[stage]||stage.replaceAll('_',' ');
  const stopped=last?.requestedMode==='host'&&last.log;
  const lateExit=code==='ANDROID_BOOT_TIMEOUT'&&!stopped&&(last?.exitCode!==undefined||last?.processError);
  // Discovery can fail after exit. Keep the stage and only add the current
  // exit code if the host-attempt summary does not already include it.
  const discoveryExit=stage==='discovery'&&!stopped&&Number.isSafeInteger(last?.exitCode);
  const observed=lateExit?last:discoveryExit?{exitCode:last.exitCode}:null;
  const detail=stage==='process'?eventLabel(last,zh):observed?[step,eventLabel(observed,zh)].join(zh?'，':', '):step;
  const cause=code==='ANDROID_BOOT_TIMEOUT'?(zh?'安卓启动超时':'Android startup timed out')
    :(zh?'安卓启动未完成':'Android startup did not complete');
  const status=zh?`${cause}（${detail}）。请先刷新设备列表。`:`${cause} (${detail}). Refresh the device list before retrying.`;
  // 启动重试进程之前也可能出错，不能把第一轮的退出码归给配置或日志步骤。
  const single=last&&!diagnostics.retried&&(zh?`请求以 ${last.requestedMode} 启动，未重试。`:
    `Requested ${last.requestedMode} mode. No retry started.`);
  const prefix=stopped?(zh?`首次 host 启动中断（${eventLabel(last,zh)}），未启动重试进程。`:
    `The first host attempt stopped (${eventLabel(last,zh)}). No retry process started.`):diagnostics.notice||single;
  const hints=_agent===true?attempts.map((attempt,i)=>logHint(attempt,i,zh)):[];
  const message=[prefix,status,...hints].filter(Boolean).join(zh?'':' ');
  return Object.assign(fail(code,message,attempts.length||error.execution==='unknown'?'unknown':'not_executed'),{bootDiagnostics:diagnostics});
}
const MODELS=[
  {identifier:'android:phone',name:'Android Phone',platform:'android',width:1080,height:2400,density:420},
  {identifier:'android:tablet',name:'Android Tablet',platform:'android',width:1600,height:2560,density:320},
];
function ini(raw){return Object.fromEntries(raw.split(/\r?\n/).map(l=>/^\s*([^#;=]+?)\s*=\s*(.*?)\s*$/.exec(l)).filter(Boolean).map(m=>[m[1],m[2]]));}
function processAlive(pid){try{process.kill(pid,0);return true;}catch(e){if(e.code==='ESRCH')return false;throw e;}}
async function freePort(){return new Promise((resolve,reject)=>{const s=net.createServer();s.on('error',reject);s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>resolve(p));});});}
// adb keeps its signing key in the user's Android directory. The emulator
// injects the key from ANDROID_EMULATOR_HOME, copying the adb key only when
// its own copy is missing, so a first boot on a fresh Mac must create the
// adb key first and later boots must not keep a stale private copy.
function adbKeyPath(env=process.env){
  if(env.ANDROID_USER_HOME)return path.join(env.ANDROID_USER_HOME,'adbkey');
  return path.join(env.ANDROID_SDK_HOME?path.join(env.ANDROID_SDK_HOME,'.android'):path.join(os.homedir(),'.android'),'adbkey');
}
function createDevices({root,sdk,run,children,spawn:launchProcess=spawn,gpuMode:initialGpuMode='auto'}){
  const avds=path.join(root,'avd'),processes=new Map(),stopping=new WeakSet();let preferAuto=false;
  let chosenGpuMode=initialGpuMode;
  async function trustAdb(local){
    try{await run(local.adb,['start-server'],{timeout:15000});}catch{/* The boot loop reports adb failures. */}
    const user=await fs.readFile(adbKeyPath()).catch(()=>null);if(!user)return;
    const own=path.join(root,'adbkey');if((await fs.readFile(own).catch(()=>null))?.equals(user))return;
    const next=own+'.'+randomUUID()+'.tmp';
    try{await fs.writeFile(next,user,{mode:0o600,flag:'wx'});await fs.rename(next,own);}finally{await fs.rm(next,{force:true});}
  }
  const file=id=>{if(!UUID.test(id))throw fail('INVALID_DEVICE','Use an exact device ID returned by this plugin.');return path.join(avds,id.toUpperCase()+'.json');};
  const discovery=[path.join(os.homedir(),'Library/Caches/TemporaryItems/avd/running'),path.join(process.env.XDG_RUNTIME_DIR||path.join(os.homedir(),'.cache'),'avd/running'),path.join(process.env.LOCALAPPDATA||os.tmpdir(),'Temp/avd/running'),path.join(os.tmpdir(),'avd/running')];
  async function metadata(id){try{
    const d=JSON.parse(await fs.readFile(file(id),'utf8')),avdName='cindy_'+id.toUpperCase().replace(/-/g,''),model=MODELS.find(m=>m.identifier===d.deviceType);
    if(d.udid!==id.toUpperCase()||d.avdName!==avdName||d.directory!==path.join(avds,avdName+'.avd')||!model)throw fail('DEVICE_METADATA_INVALID','The private Android device definition is damaged. Restore it before operating this device.');
    return {...d,model};
  }catch(e){if(e.code==='ENOENT')throw fail('DEVICE_NOT_OWNED','This Android device does not belong to the plugin.');throw e;}}
  async function endpoint(device){
    for(const directory of discovery){
      for(const name of await fs.readdir(directory).catch(e=>{if(e.code==='ENOENT')return [];throw e;})){
        if(!/^pid_\d+(?:_info)?\.ini$/.test(name))continue;
        const info=ini(await fs.readFile(path.join(directory,name),'utf8').catch(e=>{if(e.code==='ENOENT')return '';throw e;}));
        if(info['avd.id']!==device.avdName||path.resolve(info['avd.dir']||'')!==path.resolve(device.directory))continue;
        const pid=Number(name.match(/\d+/)[0]);if(!processAlive(pid))continue;
        const port=Number(info['grpc.port']),serial=Number(info['port.serial']);
        if(!Number.isInteger(port)||port<1024||port>65535||!Number.isInteger(serial)||serial<5554||serial>5682||!info['grpc.token'])throw fail('DEVICE_DISCOVERY_UNCONFIRMED','The running private Android device has an invalid connection record. Inspect its state before changing this device.');
        return {port,token:info['grpc.token'],serial:`emulator-${serial}`,pid};
      }
    }
    return null;
  }
  function setGpuMode(mode){chosenGpuMode=mode;}
  function gpuMode(){return chosenGpuMode;}
  async function devices(){
    const local=await sdk.inspect(),out=[];
    for(const name of await fs.readdir(avds).catch(e=>{if(e.code==='ENOENT')return [];throw e;})){
      if(!UUID.test(name.slice(0,-5))||!name.endsWith('.json'))continue;
      const d=await metadata(name.slice(0,-5)),ep=await endpoint(d);let state='Shutdown';
      if(ep){try{const {stdout}=await run(local.adb,['-s',ep.serial,'shell','getprop','sys.boot_completed'],{timeout:2000});state=stdout==='1'?'Booted':'Booting';}catch{state='Booting';}}
      else if(processes.get(d.udid)?.exitCode===null)state='Booting';
      const drawn=state==='Shutdown'?{}:await renderer(d);
      out.push({udid:d.udid,name:d.name,state,platform:'android',runtime:d.runtime,deviceType:d.deviceType,isAvailable:local.images.some(i=>i.identifier===d.runtime)&&!!local.emulator&&!!local.adb,...drawn});
    }
    return out;
  }
  async function target(p,booted=true){
    const d=await metadata(p.udid),ep=await endpoint(d);
    if(booted&&!ep)throw fail('DEVICE_NOT_BOOTED','Start this Android device first.');
    return {...d,endpoint:ep};
  }
  async function adb(device,args,{deadline,mutation=false,timeout=30000,...options}={}){
    const ep=await endpoint(device);if(!ep)throw fail('DEVICE_NOT_BOOTED','Start this Android device first.');
    const local=await sdk.inspect();
    // ADB serials are ports and can be reused by Android Studio. Confirm the
    // exact private AVD before every command, including after worker restart.
    const named=await run(local.adb,['-s',ep.serial,'emu','avd','name'],commandBudget(4000,deadline));
    if(named.stdout.split(/\r{0,2}\n/,1)[0]!==device.avdName)throw fail('DEVICE_NOT_OWNED','The Android connection now belongs to another device. Refresh this plugin.');
    // adb shell joins its arguments into a remote shell command. Quote every
    // argument there even though the host itself always uses shell:false.
    const remote=args[0]==='shell'?['shell',...args.slice(1).map(v=>"'"+String(v).replace(/'/g,"'\\''")+"'")]:args;
    return run(local.adb,['-s',ep.serial,...remote],{...options,mutation,...commandBudget(timeout,deadline)});
  }
  async function create(p){
    const model=MODELS.find(m=>m.identifier===p.deviceType),local=await sdk.inspect(),image=local.images.find(i=>i.identifier===p.runtime);
    if(!local.ready)throw fail('ANDROID_SETUP_REQUIRED','Open the simulator setup page to install the Android environment.');
    if(!model||!image)throw fail('INVALID_ARGUMENT','Choose an Android model and runtime from environment.');
    if(typeof p.name!=='string'||!p.name.trim()||p.name.length>80||/[\x00-\x1f\x7f]/.test(p.name))throw fail('INVALID_ARGUMENT','Use a device name of 1–80 characters without control characters.');
    const udid=randomUUID().toUpperCase(),avdName='cindy_'+udid.replace(/-/g,''),directory=path.join(avds,avdName+'.avd');
    const taken=new Set((await devices()).map(d=>d.name.toLowerCase()));let name=p.name.trim();for(let n=2;taken.has(name.toLowerCase());n++)name=p.name.trim()+' '+n;
    const d={udid,name,platform:'android',runtime:p.runtime,deviceType:p.deviceType,avdName,directory,model};
    await fs.mkdir(directory,{recursive:true,mode:0o700});
    const config={AvdId:avdName,'avd.ini.encoding':'UTF-8','avd.ini.displayname':name,'image.sysdir.1':image.directory+path.sep,'abi.type':image.abi,'hw.cpu.arch':image.abi==='arm64-v8a'?'arm64':'x86_64','hw.cpu.ncore':4,'hw.ramSize':2048,
      'hw.lcd.width':model.width,'hw.lcd.height':model.height,'hw.lcd.density':model.density,'hw.gpu.enabled':'yes','hw.gpu.mode':'auto','hw.keyboard':'yes','hw.mainKeys':'no','hw.dPad':'no','hw.screen':'multi-touch','hw.battery':'yes','hw.gps':'yes','hw.accelerometer':'yes','hw.sensors.orientation':'yes','hw.camera.back':'none','hw.camera.front':'none','hw.audioInput':'no','disk.dataPartition.size':'6G','fastboot.forceColdBoot':'yes','showDeviceFrame':'no'};
    try{
      await fs.writeFile(path.join(directory,'config.ini'),Object.entries(config).map(([k,v])=>`${k}=${v}`).join('\n')+'\n',{mode:0o600});
      await fs.writeFile(path.join(avds,avdName+'.ini'),`avd.ini.encoding=UTF-8\npath=${directory}\ntarget=android-${image.version}\n`,{mode:0o600});
      await fs.writeFile(file(udid),JSON.stringify(d),{flag:'wx',mode:0o600});
    }catch(e){
      const cleanupErrors=[];
      for(const target of [directory,path.join(avds,avdName+'.ini'),file(udid)])try{await fs.rm(target,{recursive:true,force:true});}catch(error){cleanupErrors.push(error.message);}
      e.execution='unknown';e.message+=' Device '+udid+(cleanupErrors.length?' creation rollback was incomplete: '+cleanupErrors.join('; '):' creation failed after writing files; rollback completed. Inspect devices before retrying.');throw e;
    }
    return {udid,name,runtime:p.runtime,platform:'android',execution:'executed'};
  }
  async function boot(p){
    if(p.audioEnabled!==undefined&&typeof p.audioEnabled!=='boolean')throw fail('INVALID_ARGUMENT','audioEnabled 必须为 true 或 false。');
    const attempts=[];
    let d,local,stage='discovery';
    const launch=async mode=>{
      stage='config';
      const configPath=path.join(d.directory,'config.ini'),config=ini(await fs.readFile(configPath,'utf8'));
      config['hw.audioInput']='no';config['hw.audioOutput']=p.audioEnabled===true?'yes':'no';
      await fs.writeFile(configPath,Object.entries(config).map(([k,v])=>`${k}=${v}`).join('\n')+'\n',{mode:0o600});
      stage='port';
      const port=await freePort();
      const env={...process.env,ANDROID_AVD_HOME:avds,ANDROID_EMULATOR_HOME:root,ANDROID_HOME:path.dirname(path.dirname(local.emulator)),ANDROID_SDK_ROOT:path.dirname(path.dirname(local.emulator))};
      stage='log';
      const logs=await fs.open(path.join(d.directory,'emulator.log'),'w',0o600);
      stage='spawn';
      try{
        const child=launchProcess(local.emulator,['-avd',d.avdName,'-no-window','-gpu',mode,'-no-boot-anim','-no-snapshot',...(p.audioEnabled===true?[]:['-no-audio']),'-grpc',String(port),'-grpc-use-token','-no-metrics','-camera-back','none','-camera-front','none'],{env,stdio:['ignore',logs.fd,logs.fd],windowsHide:true});
        const attempt={requestedMode:mode};
        attempts.push(attempt);children.add(child);processes.set(d.udid,child);
        const release=()=>{
          if(stopping.has(child))attempt.stopRequested=true;
          if(processes.get(d.udid)===child)processes.delete(d.udid);
          children.delete(child);
        };
        child.on('error',error=>{
          attempt.processError??=processErrors.has(error?.code)?error.code:'unknown';
          release();
        });
        child.on('exit',(code,signal)=>{
          attempt.exitCode=Number.isSafeInteger(code)?code:null;
          if(signals.has(signal))attempt.signal=signal;
          release();
        });
        stage='close_log';
      }finally{
        try{await logs.close();}catch(e){if(stage==='close_log')throw e;}
      }
    };
    try{
      d=await target(p,false);
      let ep=d.endpoint;
      stage='sdk';local=await sdk.inspect();
      stage='config';
      if(ep&&p.audioEnabled!==undefined&&(await audioStatus(d)).enabled!==p.audioEnabled)throw fail('AUDIO_RESTART_REQUIRED','改变安卓电脑声音需要重启设备。确认 App 可以退出后，使用 device action=audio restart=true。');
      if(!local.ready)throw fail('ANDROID_SETUP_REQUIRED','Open simulator setup to install the Android environment.');
      if(!ep&&!processes.has(d.udid)){
        stage='adb';await trustAdb(local);
        // 无显示的 Linux 可能一直没有退出事件。沿用既有的首轮选择和单次重试策略。
        const headlessLinux=os.platform()==='linux'&&!process.env.DISPLAY&&!process.env.WAYLAND_DISPLAY;
        const mode=chosenGpuMode==='host'||chosenGpuMode==='software'?chosenGpuMode:(preferAuto||headlessLinux?'auto':'host');
        await launch(mode);
      }
      const deadline=p._deadline??Date.now()+105000;
      stage='discovery';
      while(Date.now()<deadline-1000){
        stage='discovery';
        ep=await endpoint(d);
        if(ep){
          let ready=false;
          try{
            const r=await adb(d,['shell','getprop','sys.boot_completed'],{deadline,timeout:3000});
            ready=r.stdout==='1';stage='waiting_for_android';
          }catch{stage='adb_status';}
          if(ready){
            const drawn=await renderer(d);
            return {udid:d.udid,state:'Booted',platform:'android',execution:attempts.length?'executed':'not_executed',...drawn,
              ...(attempts.length?{bootDiagnostics:bootDiagnostics(attempts,p._locale,drawn.rendererMode)}:{})};
          }
        }
        if(attempts.length&&!processes.has(d.udid)){
          const current=attempts.at(-1);
          // 下一次 launch 会覆盖日志。只在当前请求中保留首轮的受控摘要。
          if(current.requestedMode==='host'){
            preferAuto=true;
            const retryMode=chosenGpuMode==='software'?'software':'auto';
            current.log=await readBootLog(d);
            if(Date.now()>=deadline)break;
            await launch(retryMode);
            stage='discovery';continue;
          }
          current.log=await readBootLog(d);
          stage='process';
          throw fail('ANDROID_BOOT_FAILED','Android Emulator stopped during startup.','unknown');
        }
        await sleep(500);
      }
      // An exit during the last sleep is still evidence. Do not start another
      // process or extend the readiness window just to collect it.
      const last=attempts.at(-1);
      const remaining=deadline-Date.now();
      if(last&&!last.log&&!processes.has(d.udid)&&remaining>0){
        // Spend at most one poll interval within the existing budget. A late
        // read owns its handle and cannot update the receipt after the race.
        let timer;
        try{
          last.log=await Promise.race([readBootLog(d),new Promise(resolve=>{
            timer=setTimeout(()=>resolve({status:'unavailable'}),Math.min(500,remaining));
          })]);
        }finally{clearTimeout(timer);}
      }
      throw fail('ANDROID_BOOT_TIMEOUT','Android readiness could not be confirmed.','unknown');
    }catch(error){
      if(['INVALID_DEVICE','DEVICE_METADATA_INVALID','DEVICE_NOT_OWNED','AUDIO_RESTART_REQUIRED','ANDROID_HOST_UNSUPPORTED','ANDROID_SETUP_REQUIRED'].includes(error.code))throw error;
      throw bootFailure(error,stage,attempts,p);
    }
  }
  async function shutdown(p){
    const d=await target(p,false),child=processes.get(d.udid);
    if(child)stopping.add(child);
    if(!d.endpoint){
      if(!child)return {udid:d.udid,state:'Shutdown',execution:'not_executed'};
      // Only a child launched by this worker can be stopped before discovery.
      try{
      child.kill('SIGTERM');const until=Date.now()+5000;
      while(processes.has(d.udid)&&Date.now()<until)await sleep(100);
      if(processes.has(d.udid)){child.kill('SIGKILL');for(let i=0;i<20&&processes.has(d.udid);i++)await sleep(100);}
      if(processes.has(d.udid))throw fail('STOP_UNCONFIRMED','The starting emulator has not confirmed shutdown. Refresh devices.','unknown');
      return {udid:d.udid,state:'Shutdown',execution:'executed'};
      }catch(e){e.execution='unknown';throw e;}
    }
    try{await rpc(d.endpoint,'setVmState',{state:5},{deadline:Date.now()+10000});}catch{/* Shutdown closes its own connection; confirm below. */}
    // Discovery can disappear before QEMU exits and releases the AVD lock.
    // Also wait for rediscovered processes inherited from a previous worker.
    const until=Date.now()+30000;while(Date.now()<until){try{if(!await endpoint(d)&&!processes.has(d.udid)&&!processAlive(d.endpoint.pid))return {udid:d.udid,state:'Shutdown',execution:'executed'};}catch(e){e.execution='unknown';throw e;}await sleep(250);}
    throw fail('STOP_UNCONFIRMED','Android shutdown was requested but has not completed. Refresh device state.','unknown');
  }
  async function audioStatus(d){
    const config=ini(await fs.readFile(path.join(d.directory,'config.ini'),'utf8'));
    return {enabled:config['hw.audioOutput']==='yes',restartRequired:true};
  }
  async function audio(p){
    const d=await target(p),current=await audioStatus(d);
    if(p.audioEnabled===undefined)return {udid:d.udid,...current};
    if(typeof p.audioEnabled!=='boolean')throw fail('INVALID_ARGUMENT','audioEnabled 必须为 true 或 false。');
    if(current.enabled===p.audioEnabled)return {udid:d.udid,...current,execution:'not_executed'};
    if(p.restart!==true)throw fail('AUDIO_RESTART_REQUIRED','改变安卓电脑声音需要重启设备并退出 App。获得用户同意后，使用 restart=true。');
    await shutdown(p);
    try {
      const result=await boot(p);
      return {udid:d.udid,...await audioStatus(d),state:result.state,restarted:true,appTerminated:true,execution:'executed',
        ...(result.bootDiagnostics?{bootDiagnostics:result.bootDiagnostics,rendererMode:result.rendererMode}:{})};
    }catch(error){error.execution='unknown';error.message='设备已关闭，重新启动未完成；请先检查 devices，不要重复重启。'+error.message;throw error;}
  }
  async function manage(method,p){
    const d=await target(p,false);
    if(method==='rename_device'){
      if(typeof p.name!=='string'||!p.name.trim()||p.name.length>80||/[\x00-\x1f\x7f]/.test(p.name))throw fail('INVALID_ARGUMENT','Use a device name of 1–80 characters.');
      const {endpoint:_,...saved}=d;saved.name=p.name.trim();try{await fs.writeFile(file(d.udid),JSON.stringify(saved),{mode:0o600});}catch(e){e.execution='unknown';throw e;}return {udid:d.udid,name:saved.name,execution:'executed'};
    }
    const completedSteps=[];let stopped=null,failedStep='shutdown',entry,writeStarted=false;
    try{
      stopped=await shutdown(p);completedSteps.push({step:'shutdown',execution:stopped.execution});
      if(method==='delete_device'){
        for(const [step,target] of [['remove-avd-directory',d.directory],['remove-avd-ini',path.join(avds,d.avdName+'.ini')],['remove-device-metadata',file(d.udid)]]){
          failedStep=step;writeStarted=true;await fs.rm(target,{recursive:true,force:true});completedSteps.push({step});
        }
      }else{
        // Retain the definition; remove only this private AVD's writable data.
        failedStep='list-avd-data';
        for(const name of (await fs.readdir(d.directory)).sort())if(name!=='config.ini'){
          failedStep='erase-entry';entry=name;writeStarted=true;await fs.rm(path.join(d.directory,name),{recursive:true,force:true});completedSteps.push({step:failedStep,entry});
        }
      }
      return {udid:d.udid,execution:'executed',completedSteps};
    }catch(e){
      return {udid:d.udid,outcome:'partial',execution:writeStarted||stopped?.execution==='executed'?'unknown':e.execution||'not_executed',completedSteps,failedStep,...(entry?{entry}:{}),...(stopped?{shutdown:stopped}:{}),deviceError:{code:e.code||'DEVICE_CHANGE_FAILED',message:e.message,execution:e.execution||'unknown'},nextAction:'Inspect this private device and the completed steps before continuing; do not blindly repeat deletion or erasure.'};
    }
  }
  return {devices,target,adb,create,boot,shutdown,manage,endpoint,audio,setGpuMode,gpuMode,owns:id=>UUID.test(id||'')?fs.access(file(id)).then(()=>true,()=>false):Promise.resolve(false),models:MODELS};
}
module.exports={createDevices,MODELS,ini};
