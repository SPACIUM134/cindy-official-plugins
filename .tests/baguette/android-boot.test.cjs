'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const path=require('node:path').posix;
const vm=require('node:vm');
const source=require('node:fs').readFileSync(require.resolve('../../cindy-simulator/node/android/devices.cjs'),'utf8');
const M=require('../../cindy-simulator/node/control-model.js');
const udid='00000000-0000-4000-8000-000000000001';

// 只模拟平台边界。退出事件、端点出现和每次截断都由同一个虚拟时钟排序。
function fixture({mode='auto',online=false,steps=[],failAt,booted=true,onTick}={}) {
  const avdName='cindy_'+udid.replaceAll('-',''),directory='/fixture/avd/'+avdName+'.avd';
  const meta={udid,avdName,directory,deviceType:'android:phone'};
  const children=new Set(),modes=[],events=[],clock=[];
  let log='stale gles_mode_selected:host',now=0,readCloses=0;
  function schedule(cb,ms){
    const timer={at:now+ms,cb};
    clock.push(timer);clock.sort((a,b)=>a.at-b.at);
    return timer;
  }
  function cancel(timer){
    const index=clock.indexOf(timer);
    if(index!==-1)clock.splice(index,1);
  }
  const secret=()=>Object.assign(Error('C:\\Users\\MASK_A\\private.ini\ngrpc.token=MASK_F'),{code:'EACCES'});
  const fs={
    async readdir(dir){
      if(dir==='/fixture/avd')return [udid+'.json'];
      if(failAt==='initial'||(failAt==='discovery'&&modes.length)||(failAt==='retry-discovery'&&modes.length===2))throw secret();
      return online?['pid_42.ini']:[];
    },
    async readFile(file){
      if(file.endsWith('adbkey'))return null;
      if(file.endsWith('config.ini'))return '';
      if(file.endsWith('.json'))return JSON.stringify(meta);
      if(file.endsWith('pid_42.ini'))return 'avd.id='+avdName+'\navd.dir='+directory+'\ngrpc.port=7000\nport.serial=5554\ngrpc.token=MASK_F';
      assert.fail(file);
    },
    async writeFile(){if(failAt==='config')throw secret();},
    async open(file,flags){
      assert.equal(file,directory+'/emulator.log');
      events.push(flags);
      if(flags==='w'){if(failAt==='log')throw secret();log='';}
      if(flags==='r'&&failAt==='read')throw secret();
      return {fd:7,async close(){if(flags==='r')readCloses++;},async read(buffer){
        const step=steps[modes.length-1];
        const delay=step?.readDelay??(failAt==='slow'?4000:0);
        if(delay)await new Promise(resolve=>schedule(resolve,delay));
        if(step?.readError)throw secret();
        return {bytesRead:buffer.write(log),buffer};
      }};
    },
  };
  const modules={
    'node:fs/promises':fs,'node:path':path,'node:os':{platform:()=>'win32',tmpdir:()=>'/tmp',homedir:()=>'/home'},
    'node:net':{createServer:()=>({on(){},listen(a,b,cb){cb();},address:()=>({port:7000}),close(cb){cb();}})},
    'node:child_process':{},'node:crypto':{},'./grpc.cjs':{},'../budget.cjs':{commandBudget:()=>({})},
  };
  const mod={exports:{}};
  vm.runInNewContext(source,{module:mod,Buffer,require:k=>modules[k],Date:{now:()=>now},
    process:{env:{},kill(pid,sig){assert.equal(pid,42);assert.equal(sig,0);}},
    setTimeout:schedule,clearTimeout:cancel});
  const api=mod.exports.createDevices({root:'/fixture',children,gpuMode:mode,
    sdk:{inspect:async()=>({ready:true,emulator:'/sdk/bin/emu',adb:'adb',images:[]})},
    run:async(_,args)=>{
      if(failAt==='adb'&&args.includes('shell'))throw secret();
      return {stdout:args.includes('emu')?avdName:booted?'1':'0'};
    },
    spawn(_,args,opts){
      if(failAt==='spawn'||(failAt==='retry'&&modes.length))throw secret();
      assert.deepEqual(Array.from(opts.stdio),['ignore',7,7]);
      const child=new EventEmitter(),step=steps[modes.length]||{};
      modes.push(args[args.indexOf('-gpu')+1]);child.exitCode=null;
      child.kill=sig=>child.emit('exit',null,sig);
      log=step.log||'';online=!!step.online;
      queueMicrotask(()=>step.event?.(child,api));
      return child;
    }});
  const flush=()=>new Promise(resolve=>setImmediate(resolve));
  const tick=async()=>{
    assert.ok(clock.length);
    const {at,cb}=clock.shift();
    now=Math.max(at,now);onTick?.(now,children,ms=>{now+=ms;});cb();await flush();
  };
  const boot=async(extra={})=>{
    let result,error;
    api.boot({udid,_locale:'zh-CN',_deadline:now+4000,...extra}).then(r=>result=r,e=>error=e);
    await flush();
    for(let i=0;clock.length&&!result&&!error&&i<12;i++)await tick();
    if(error)throw error;
    assert.ok(result,'boot did not settle within its original budget');
    return result;
  };
  return {api,boot,events,modes,children,now:()=>now,tick,pending:()=>clock.length,readCloses:()=>readCloses,disconnect:()=>{online=false;for(const c of children)c.emit('exit',0);}};
}
const exit=code=>child=>child.emit('exit',code,null);
const selected=mode=>'INFO | emuglConfig_init: gles_mode_selected:'+mode+'\n';

test('Android captures the first exit and log before truncation and shows one dismissible retry result',async()=>{
  const f=fixture({steps:[{event:exit(17),log:selected('host')+'ERROR | /home/MASK_B grpc.token=MASK_F'},
    {online:true,log:selected('swiftshader_indirect')},{online:true,log:selected('host')}]});
  const result=await f.boot();
  assert.deepEqual(f.modes,['host','auto']);
  assert.deepEqual(f.events,['w','r','w','r']);
  assert.equal(result.state,'Booted');
  assert.equal(result.renderer,'software');
  assert.equal(result.rendererMode,'swiftshader_indirect');
  const {attempts,retried,notice}=result.bootDiagnostics;
  assert.equal(retried,true);
  assert.deepEqual(Array.from(attempts,a=>a.requestedMode),f.modes);
  assert.equal(attempts[0].exitCode,17);
  assert.equal(attempts[0].log.rendererMode,'host');
  assert.equal(attempts[0].log.severity,'ERROR');
  assert.ok(!('exitCode' in attempts[1]));
  assert.match(notice,/17.*auto.*swiftshader_indirect/);
  assert.doesNotMatch(JSON.stringify(result),/MASK_|grpc\.token|驱动|显卡/);
  const nodes=[];
  const doc={getElementById:()=>null,body:{append(){}},createElement(){
    const node={append(){},setAttribute(k,v){this[k]=v;},addEventListener(k,fn){this[k]=fn;},remove(){this.removed=true;}};
    nodes.push(node);return node;
  }};
  M.showMemoryNotice(result,'zh-CN',undefined,'Pixel',doc);
  assert.equal(nodes.filter(n=>n.role==='status').length,1);
  assert.equal(nodes[2].textContent,'Pixel · '+notice);
  nodes[3].click();assert.ok(nodes[1].removed);
  const listed=(await f.api.devices())[0];
  assert.equal(listed.rendererMode,result.rendererMode);
  assert.ok(!listed.bootDiagnostics);
  const reuse=await f.boot();
  assert.equal(reuse.execution,'not_executed');
  assert.ok(!reuse.bootDiagnostics);
  f.disconnect();
  const next=await f.boot();
  assert.deepEqual(f.modes,['host','auto','auto']);
  assert.equal(next.renderer,'gpu');
  assert.equal(next.bootDiagnostics.retried,false);
  assert.ok(!next.bootDiagnostics.notice&&!('exitCode' in next.bootDiagnostics.attempts[0]));
  assert.equal(attempts[1].exitCode,undefined,'a later exit must not rewrite a completed receipt');
});

test('Android never infers a renderer from a requested mode, conflict, unknown token or unreadable log',async()=>{
  for(const log of ['',selected('MASK_G'),selected('host')+selected('swangle'),selected('host')+selected('MASK_G'),
    'x'.repeat(256*1024)+'\n'+selected('host'),'x'.repeat(256*1024-24)+'\n'+'gles_mode_selected:hostile', 'not_gles_mode_selected:host']){
    const f=fixture({steps:[{log:'GPU driver MASK_J \\\\MASK_C\\share\nfile:///D:/MASK_D %2Fhome%2FMASK_E\nMASK_H\x00',event:exit(17)},{log,online:true}]});
    const r=await f.boot();
    assert.equal(r.rendererMode,'unknown');assert.equal(r.renderer,undefined);
    assert.match(r.bootDiagnostics.notice,/未知/);
    assert.doesNotMatch(JSON.stringify(r),/MASK_|显卡|驱动|软件渲染|GPU|file:|share/i);
  }
  const r=await fixture({failAt:'read',steps:[{event:exit(17)},{online:true}]}).boot({_locale:'en'});
  assert.equal(r.bootDiagnostics.attempts[0].log.status,'unavailable');
  assert.match(r.bootDiagnostics.notice,/exit code 17.*auto.*unknown/);
  assert.equal(r.renderer,undefined);
});
test('Android records exit signals, process errors, and late events on their own attempts only',async()=>{
  let old;
  const f=fixture({steps:[
    {event:(c,api)=>{old=c;api.setGpuMode('software');c.emit('error',Object.assign(Error('MASK_I'),{code:'EACCES'}));}},
    {online:true,log:selected('swangle')+selected('swangle'),event:()=>old.emit('exit',null,'SIGABRT')},
  ]});
  const r=await f.boot(),[first,last]=r.bootDiagnostics.attempts;
  assert.deepEqual(f.modes,['host','software']);assert.equal(f.children.size,1);
  assert.equal(first.processError,'EACCES');assert.equal(first.exitCode,null);assert.equal(first.signal,'SIGABRT');
  assert.ok(!last.signal&&!last.processError);
  assert.match(r.bootDiagnostics.notice,/SIGABRT.*software.*swangle/);
  assert.doesNotMatch(JSON.stringify(r),/MASK_/);
  const probe=await fixture({steps:[{event:c=>{c.emit('error',{code:'MASK_E'});c.emit('exit',null,'MASK_S');}},{online:true}]}).boot();
  assert.equal(probe.bootDiagnostics.attempts[0].processError,'unknown');
  assert.doesNotMatch(JSON.stringify(probe),/MASK_/);
});
test('Android preserves both failed attempts, and never retries an explicit software launch',async()=>{
  for(const mode of ['auto','software']){
    const f=fixture({mode,steps:[{event:exit(17),log:selected('host')},{event:exit(9),log:selected('swangle')}]});
    await assert.rejects(f.boot(),e=>{
      assert.equal(e.code,'ANDROID_BOOT_FAILED');assert.equal(e.execution,'unknown');
      assert.deepEqual(Array.from(e.bootDiagnostics.attempts,a=>a.exitCode),mode==='auto'?[17,9]:[17]);
      assert.equal(e.bootDiagnostics.retried,mode==='auto');
      if(mode==='auto')assert.match(e.message,/17.*auto.*9.*刷新/);
      return true;
    });
    assert.deepEqual(f.modes,mode==='auto'?['host','auto']:['software']);
  }
});
test('Android keeps the original deadline and the last verified startup stage',async()=>{
  for(const [stage,online,failAt] of [['discovery',false],['waiting_for_android',true],['adb_status',true,'adb']]){
    const f=fixture({booted:false,failAt,steps:[{event:exit(17)},{online}]});
    await assert.rejects(f.boot(),e=>{
      assert.equal(e.code,'ANDROID_BOOT_TIMEOUT');
      assert.equal(e.bootDiagnostics.stage,stage);
      assert.equal(e.bootDiagnostics.attempts[0].exitCode,17);
      assert.doesNotMatch(e.message,/MASK_|设备已就绪/);return true;
    });
    assert.equal(f.now(),3000);assert.deepEqual(f.modes,['host','auto']);
  }
});
test('Android startup errors keep only their step and safe code, never a prior log or raw exception',async()=>{
  for(const failAt of ['initial','config','log','spawn','discovery']){
    const f=fixture({failAt});
    await assert.rejects(f.boot(),e=>{
      assert.equal(e.code,'EACCES');
      assert.equal(e.bootDiagnostics.stage,failAt==='initial'?'discovery':failAt);
      assert.doesNotMatch(JSON.stringify(e)+e.message,/MASK_|private\.ini|grpc\.token|stale/);
      return true;
    });
    assert.ok(!f.events.includes('r'));
  }
});
test('Android discovery reports a confirmed exit from the current launch once on the page and in the Agent message',async()=>{
  for(const _locale of ['zh-CN','en'])for(const _agent of [false,true]){
    const zh=_locale==='zh-CN',stage=zh?'查找设备':'discovery',label=zh?'退出码 ':'exit code ';
    for(const mode of ['auto','software']){
      for(const code of [17,0]){
        const f=fixture({mode,failAt:'discovery',steps:[{event:exit(code),log:'PANIC: MASK_RAW'}]});
        const e=await f.boot({_locale,_agent}).catch(e=>e);
        assert.equal(e.code,'EACCES');assert.equal(e.execution,'unknown');
        assert.equal(e.bootDiagnostics.stage,'discovery');
        assert.equal(e.bootDiagnostics.attempts[0].exitCode,code);
        assert.ok(e.message.includes(stage+(zh?'，':', ')+label+code));
        assert.equal(e.message.split(label).length,2);
        assert.doesNotMatch(e.message,/MASK_|PANIC|private\.ini|grpc\.token|GPU/);
        assert.deepEqual(f.events,['w']);
        assert.deepEqual(f.modes,[mode==='auto'?'host':mode]);
      }
    }
  }
});

test('Android discovery never reuses an earlier exit or turns an error, signal or late event into a retry exit code',async()=>{
  for(const [event,code] of [
    [exit(9),9],[undefined,undefined],[child=>child.emit('exit',null,'SIGTERM'),null],[child=>child.emit('error',{code:'EIO'}),undefined],
  ]){
    const f=fixture({failAt:'retry-discovery',steps:[{event:exit(7),log:'ERROR: MASK_FIRST'},{event}]});
    const e=await f.boot({_agent:true}).catch(e=>e);
    assert.equal(e.code,'EACCES');assert.equal(e.bootDiagnostics.stage,'discovery');
    assert.equal(e.bootDiagnostics.attempts[1].exitCode,code);
    assert.deepEqual(f.modes,['host','auto']);assert.deepEqual(f.events,['w','r','w']);
    assert.match(e.message,/退出码 7.*auto.*查找设备/);
    assert.deepEqual(e.message.match(/退出码 \d+/g),code===9?['退出码 7','退出码 9']:['退出码 7']);
    assert.doesNotMatch(e.message,/MASK_|SIGTERM|EIO|进程已停止|GPU/);
    if(!event){
      assert.equal(f.children.size,1);
      const snapshot=e.message+JSON.stringify(e.bootDiagnostics);
      for(const child of f.children)child.emit('exit',9,null);
      assert.equal(e.message+JSON.stringify(e.bootDiagnostics),snapshot);
    }
  }
});

test('Android marks an observed stop request without changing the module retry policy',async()=>{
  let stop;
  const f=fixture({steps:[{event:(_,api)=>{stop=api.shutdown({udid});}},{online:true}]});
  const r=await f.boot();
  assert.equal((await stop).state,'Shutdown');
  assert.deepEqual(f.modes,['host','auto']);
  assert.equal(r.bootDiagnostics.attempts[0].stopRequested,true);
  assert.match(r.bootDiagnostics.notice,/停止请求/);
  assert.doesNotMatch(r.bootDiagnostics.notice,/故障|崩溃|GPU/);
});

test('Android retains first evidence if the retry never starts or the budget expires while reading it',async()=>{
  for(const failAt of ['slow','retry']){
    const f=fixture({failAt,steps:[{event:exit(17),log:'PANIC: MASK_I'}]});
    await assert.rejects(f.boot(),e=>{
      assert.equal(e.code,failAt==='slow'?'ANDROID_BOOT_TIMEOUT':'EACCES');
      assert.equal(e.bootDiagnostics.retried,false);
      assert.equal(e.bootDiagnostics.attempts[0].log.severity,'PANIC');
      assert.match(e.message,/17.*未启动重试进程/);
      assert.equal(e.message.split('退出码 17').length,2);
      assert.doesNotMatch(e.message,/MASK_|已用|已就绪/);
      return true;
    });
    assert.deepEqual(f.modes,['host']);
  }
  const f=fixture();
  await assert.rejects(f.boot(),e=>e.code==='ANDROID_BOOT_TIMEOUT'&&!e.bootDiagnostics.retried);
  assert.deepEqual(f.modes,['host']);
});

test('Android boot failure returns the safe attempts through the Agent tool bridge',async()=>{
  const bridge=require('node:fs').readFileSync(require.resolve('../../cindy-simulator/main.js'),'utf8');
  for(const mode of ['auto','software']){
    const f=fixture({mode,steps:[{event:exit(17),log:selected('host')+'PANIC: /home/MASK_A'},{event:exit(9)}]});
    let receive,reply;
    const cindy={
      onHostMessage(fn){receive=fn;},async send(msg){reply=msg;},
      async request(){return {context:{locale:'zh-CN'}};},
      node:{async request({method,params}){
        if(method==='device_hold')return {ok:true,result:{running:false}};
        assert.equal(method,'device');
        try{await f.boot(params);}catch(e){
          assert.equal(e.bootDiagnostics.attempts[0].log.severity,'PANIC');
          assert.equal(e.bootDiagnostics.retried,mode==='auto');
          assert.equal(e.bootDiagnostics.attempts[0].requestedMode,mode==='software'?'software':'host');
          return {ok:true,result:{ok:false,errorCode:e.code,message:e.message,execution:e.execution,
            bootDiagnostics:e.bootDiagnostics,busy:{sensitive:'MASK_B'},_modelImages:['MASK_C']}};
        }
        assert.fail('expected boot failure');
      }},
    };
    vm.runInNewContext(bridge,{cindy});
    await receive({type:'tool-call',tool:'device',callId:'boot',args:{action:'boot',udid}});
    assert.equal(reply.ok,false);
    assert.equal(reply.errorCode,'ANDROID_BOOT_FAILED');
    // The host retains only ok, errorCode and message for failed tool calls.
    assert.match(reply.message,/首轮日志.*PANIC.*渲染模式 host/);
    assert.equal(reply.result,undefined);
    if(mode==='software')assert.match(reply.message,/software.*未重试.*17/);
    else assert.match(reply.message,/首次以 host.*17.*auto.*9/);
    for(const fact of ['PANIC','退出码 17','execution: unknown',mode==='auto'?'重试一次':'未重试']){
      assert.equal(reply.message.split(fact).length,2,fact+' should appear once');
    }
    assert.doesNotMatch(JSON.stringify(reply),/MASK_|\/home|grpc\.token|_modelImages/);
  }
});

test('Android boot bounds the final log read and ignores a late result or failure',async()=>{
  for(const [readDelay,readError,lag=0] of [[4000,false],[4000,true],[40,false],[4000,false,950]]){
    const f=fixture({steps:[{log:selected('host')+'PANIC: /home/MASK_A',readDelay,readError}],onTick(now,children,elapse){
      if(now!==3000)return;
      elapse(lag); // A delayed poll may leave less time than one more interval.
      for(const child of children)child.emit('exit',17,null);
    }});
    const error=await f.boot().catch(e=>e);
    assert.equal(error.code,'ANDROID_BOOT_TIMEOUT');
    assert.equal(error.execution,'unknown');
    assert.equal(error.bootDiagnostics.stage,'discovery');
    assert.equal(error.bootDiagnostics.retried,false);
    const [attempt]=error.bootDiagnostics.attempts;
    assert.equal(attempt.exitCode,17);
    assert.match(error.message,/17.*未启动重试进程.*超时/);
    assert.ok(f.now()<=4000,'boot settled at '+f.now()+' ms for a 4000 ms budget');
    if(readDelay===40){
      assert.equal(f.now(),3040);
      assert.equal(attempt.log.severity,'PANIC');
      assert.equal(attempt.log.rendererMode,'host');
    }else{
      assert.equal(f.now(),lag?4000:3500);
      assert.equal(attempt.log.status,'unavailable');
      assert.equal(f.readCloses(),0);
      const before=error.message+JSON.stringify(error);
      await f.tick(); // The underlying file operation finishes after the caller has returned.
      assert.equal(f.now(),7000+lag);
      assert.equal(error.message+JSON.stringify(error),before);
    }
    assert.doesNotMatch(error.message+JSON.stringify(error),/MASK_|\/home|grpc\.token|GPU/);
    assert.equal(f.readCloses(),1);
    assert.equal(f.pending(),0);
    assert.deepEqual(f.modes,['host']);
  }
});

test('Android boot keeps the exit from the final sleep without another launch or a longer deadline',async()=>{
  for(const [mode,retried] of [['auto',false],['auto',true],['software',false]]){
    const last={log:'FATAL: /home/MASK_A'};
    const steps=retried?[{event:exit(17),log:'ERROR: MASK_B'},last]:[last];
    const f=fixture({mode,steps,onTick(now,children){
      if(now===3000)for(const child of children)child.emit('exit',retried?9:17,null);
    }});
    await assert.rejects(f.boot(),e=>{
      assert.equal(e.code,'ANDROID_BOOT_TIMEOUT');
      assert.equal(e.bootDiagnostics.retried,retried);
      assert.match(e.message,retried?/17.*auto.*9/:/17/);
      assert.deepEqual(e.message.match(/退出码 \d+/g),retried?['退出码 17','退出码 9']:['退出码 17']);
      assert.equal(e.bootDiagnostics.attempts.at(-1).log?.severity,'FATAL');
      assert.doesNotMatch(e.message+JSON.stringify(e.bootDiagnostics),/MASK_|GPU|已就绪/);
      return true;
    });
    assert.equal(f.now(),3000);
    assert.deepEqual(f.modes,retried?['host','auto']:[mode==='auto'?'host':mode]);
  }
});
