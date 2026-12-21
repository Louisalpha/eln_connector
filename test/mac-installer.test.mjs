import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempDisposableSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {buildMacInstaller} from '../scripts/build-mac-installer.mjs';

const source=fileURLToPath(new URL('../launcher/macos/WorkBuddyInstaller.c',import.meta.url));
const compiler=process.env.INELN_ZIG;
const request='请调用「鹰谷记录」插件，用侧栏打开鹰谷待审。';

test('the installer has a single opt-in copy action and no shell, elevated action or desktop launch',()=>{
  const code=readFileSync(source,'utf8');
  assert.equal(code.split(request).length,2);
  assert.match(code,/button returned of result.*复制指令.*set the clipboard to/);
  assert.match(code,/choose file.*WorkBuddy\.app/);
  assert.doesNotMatch(code,/do shell script|administrator privileges|tell application|\/bin\/(?:ba|z)?sh|desktop\.mjs|sudo\b|xattr\b|spctl\b/);
  assert.deepEqual([...code.matchAll(/getenv\("([^"]+)"\)/g)].map(m=>m[1]),['WORKBUDDY_CONFIG_DIR']);
});

test('the reproducible installer contains two macOS 13.5 Mach-O slices and no extra runtime dependency',
  {skip:!compiler,timeout:500000},()=>{
    const binary=buildMacInstaller();
    assert.deepEqual(buildMacInstaller(),binary);
    assert.equal(binary.readUInt32BE(0),0xcafebabe);
    assert.equal(binary.readUInt32BE(4),2);
    let end=48;
    for(const [i,cpu] of [0x1000007,0x100000c].entries()){
      const at=8+i*20,offset=binary.readUInt32BE(at+8),length=binary.readUInt32BE(at+12);
      assert.equal(binary.readUInt32BE(at),cpu);
      assert.equal(binary.readUInt32BE(at+16),14);
      assert.ok(offset>=end&&offset%16384===0);
      const slice=binary.subarray(offset,offset+length);
      assert.equal(slice.length,length);
      assert.equal(slice.readUInt32LE(0),0xfeedfacf);
      assert.equal(slice.readUInt32LE(4),cpu);
      assert.equal(slice.readUInt32LE(12),2);
      assert.ok(slice.includes('/ineln/runtime/arm64/node'));
      if(!i)assert.ok(slice.includes('/ineln/runtime/x64/node'));
      assert.ok(slice.includes('/setup/install.mjs')&&slice.includes(request));
      assert.ok(!slice.includes('WorkBuddyInstaller.c')&&!slice.includes(source));
      const libraries=[];
      let pos=32,minimum,signature=false;
      for(let j=0;j<slice.readUInt32LE(16);j++){
        const cmd=slice.readUInt32LE(pos),n=slice.readUInt32LE(pos+4);
        assert.ok(n>=8&&pos+n<=length);
        if(cmd===0x32){
          assert.equal(slice.readUInt32LE(pos+8),1);
          minimum=slice.readUInt32LE(pos+12);
        }
        if(cmd===0xc)libraries.push(slice.toString('utf8',pos+slice.readUInt32LE(pos+8),pos+n).split('\0')[0]);
        if(cmd===0x1d)signature=true;
        pos+=n;
      }
      assert.equal(pos,32+slice.readUInt32LE(20));
      assert.equal(minimum,0x000d0500);
      assert.deepEqual(libraries,['/usr/lib/libSystem.B.dylib']);
      if(i)assert.ok(signature);
      end=offset+length;
    }
    assert.equal(end,binary.length);
  });

// Compile the shipped C file with in-memory Darwin call doubles. This never
// launches osascript, Node, WorkBuddy, or a real installer on the test host.
const harness=String.raw`
#ifdef NDEBUG
#undef NDEBUG
#endif
#include <assert.h>
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#define INELN_INSTALLER_TEST
#define NATIVE_ARM arm
#define PATH_MAX 1024
#define ROOT "/private/模拟 甲's/鹰谷安装.app/Contents"
#define RES ROOT "/Resources"
#define ENTRY RES "/setup/install.mjs"
#define HOST "/Applications/测试 'A' 号/WorkBuddy.app"
#define USER_HOME "/Users/测试 用户"
#define PROFILE USER_HOME "/WorkBuddy 资料"
#define S_ISREG(mode) ((mode)==1)
#define WIFEXITED(status) ((status)>=0)
#define WEXITSTATUS(status) (status)
#define pid_t int
#define ssize_t int
#define getenv mock_getenv
typedef int posix_spawnattr_t, posix_spawn_file_actions_t;
enum { X_OK=1, R_OK=4, O_RDWR=2, POSIX_SPAWN_CLOEXEC_DEFAULT=16, _CS_DARWIN_USER_TEMP_DIR=32 };
struct stat { int st_mode; };
struct passwd { const char *pw_dir; };
static struct passwd user={USER_HOME};
static int arm, translated, no_temp, no_profile, missing, swapped, moved, mask;
static int pipes, pending, code, first, second, confirmations, selections, launches, notices, success;
static int interrupt_read, interrupt_wait, spawn_failed, script_failed;
static const char *node, *stream, *answer="install\n", *choice=HOST "/\n", *detail="安装反馈「双引号\"」\r\n";
static char shown[8192], title[256];
static int sysctlbyname(const char *name, void *out, size_t *size, void *in, size_t n) {
    assert(!arm && !strcmp(name,"sysctl.proc_translated") && *size==sizeof(int) && !in && !n);
    *(int *)out=translated;
    return translated<0?-1:0;
}
static void umask(int n) {mask=n;}
static int geteuid(void) {return 501;}
static struct passwd *getpwuid(int uid) {assert(uid==501);return &user;}
static const char *mock_getenv(const char *name) {
    assert(!strcmp(name,"WORKBUDDY_CONFIG_DIR"));
    return no_profile ? NULL : PROFILE;
}
static size_t confstr(int key, char *out, size_t n) {
    assert(key==_CS_DARWIN_USER_TEMP_DIR && n>sizeof "/private/temp/");
    if(no_temp)return 0;
    strcpy(out,"/private/temp/");
    return sizeof "/private/temp/";
}
static int _NSGetExecutablePath(char *out, uint32_t *size) {
    assert(*size>sizeof "/alias");strcpy(out,"/alias");return 0;
}
static char *realpath(const char *file, char *out) {
    const char *target=!strcmp(file,"/alias")?ROOT "/MacOS/InELNInstall":
        swapped&&!strcmp(file,ENTRY)?"/different/entry":file;
    assert(strlen(target)<PATH_MAX);strcpy(out,target);return out;
}
static int stat(const char *file, struct stat *info) {
    assert(!strcmp(file,ENTRY)||!strcmp(file,node));info->st_mode=1;return 0;
}
static int access(const char *file, int mode) {
    assert(mode==(!strcmp(file,ENTRY)?R_OK:X_OK));return missing==mode?-1:0;
}
static int chdir(const char *dir) {assert(!strcmp(dir,RES));moved=1;return 0;}
static int pipe(int out[2]) {assert(!pipes && !pending);out[0]=4;out[1]=5;pipes=2;return 0;}
static int close(int fd) {assert(fd==(pipes==2?5:4));--pipes;return 0;}
static int posix_spawnattr_init(int *p) {*p=0;return 0;}
static int posix_spawnattr_setflags(int *p, int flags) {*p=flags;return 0;}
static int posix_spawnattr_destroy(int *p) {*p=0;return 0;}
static int posix_spawn_file_actions_init(int *p) {*p=0;return 0;}
static int posix_spawn_file_actions_addopen(int *p, int fd, const char *file, int flags, int mode) {
    assert(!*p && !fd && !strcmp(file,"/dev/null") && flags==O_RDWR && !mode);++*p;return 0;
}
static int posix_spawn_file_actions_adddup2(int *p, int from, int to) {
    assert(*p==to && from==(to==1?5:0));++*p;return 0;
}
static int posix_spawn_file_actions_destroy(int *p) {*p=0;return 0;}
static int posix_spawn(int *pid,const char *file,const int *actions,const int *attr,char *const args[],char *const env[]) {
    assert(mask==077 && *actions==3 && *attr==POSIX_SPAWN_CLOEXEC_DEFAULT && pipes==2);
    assert(!strcmp(args[0],file));
    assert(!strcmp(env[0],"PATH=/usr/bin:/bin:/usr/sbin:/sbin") && !strcmp(env[1],"LANG=en_US.UTF-8"));
    code=0;stream="";
    if(!strcmp(file,"/usr/bin/osascript")){
        assert(!strcmp(args[1],"-e") && !strstr(args[2],ROOT) && !strstr(args[2],"安装反馈"));
        if(!args[3]){
            if(strstr(args[2],"choose file")){
                assert(launches==1 && first==10 && !selections);
                ++selections;stream=choice;
            }else{
                assert(!launches && !confirmations && strstr(args[2],"cancel button"));
                ++confirmations;stream=answer;code=script_failed;
            }
        }else{
            assert(args[4]&&!args[5]);++notices;
            assert(strlen(args[3])<sizeof title && strlen(args[4])<sizeof shown);
            strcpy(title,args[3]);strcpy(shown,args[4]);
            success=strstr(args[2],"复制指令")!=NULL;
            if(success)assert(strstr(args[2],"请调用「鹰谷记录」插件，用侧栏打开鹰谷待审。"));
        }
    }else{
        assert(moved && confirmations==1 && !strcmp(file,node));
        assert(!strcmp(args[1],"--disable-warning=ExperimentalWarning") && !strcmp(args[2],ENTRY));
        assert(!strcmp(env[2],"HOME=" USER_HOME));
        int idx=3;
        if(!no_temp)assert(!strcmp(env[idx++],"TMPDIR=/private/temp/"));
        if(!no_profile)assert(!strcmp(env[idx++],"WORKBUDDY_CONFIG_DIR=" PROFILE));
        assert(!env[idx]);
        if(!launches){assert(!args[3]);code=first;}
        else{
            assert(launches==1 && selections==1 && !strcmp(args[3],"--app") && !strcmp(args[4],HOST) && !args[5]);
            code=second;
        }
        ++launches;
        if(spawn_failed)return 1;
        stream=detail;
    }
    *pid=pending=91;
    return 0;
}
static int read(int fd, char *dest, size_t size) {
    assert(fd==4 && pipes==1 && pending && size>=7);
    if(interrupt_read){interrupt_read=0;errno=EINTR;return -1;}
    size_t n=strlen(stream);if(n>7)n=7;
    memcpy(dest,stream,n);stream+=n;return (int)n;
}
static int waitpid(int pid, int *status, int flags) {
    assert(!pipes && pending==pid && !flags && !*stream);
    if(interrupt_wait){interrupt_wait=0;errno=EINTR;return -1;}
    *status=code;pending=0;return pid;
}
#define main finder_main
#include "WorkBuddyInstaller.c"
#undef main
static int run(int a,int b) {
    first=a;second=b;
    moved=mask=confirmations=selections=launches=notices=success=0;
    title[0]=shown[0]=0;
    node=arm||translated==1 ? RES "/ineln/runtime/arm64/node" : RES "/ineln/runtime/x64/node";
    int result=finder_main();
    assert(!pipes && !pending && !strstr(shown,USER_HOME) && !strstr(shown,ROOT));
    return result;
}
int main(void) {
    for(int cpu=0;cpu<3;cpu++){
        arm=cpu==0;translated=cpu==1?1:-1;
        no_temp=cpu==2;no_profile=cpu==1;interrupt_read=interrupt_wait=1;
        assert(run(0,0)==0 && launches==1 && success && notices==1 && !selections);
        assert(strstr(shown,"安装反馈") && strstr(shown,REQUEST) && strstr(shown,"首次连接"));
    }
    answer="cancel\n";assert(!run(0,0) && !launches && !notices);
    answer="unexpected";assert(run(0,0)==15 && !launches && !success);
    answer="install\n";script_failed=1;assert(run(0,0)==15 && !launches);script_failed=0;
    assert(!run(10,0) && selections==1 && launches==2 && success);
    assert(run(10,10)==10 && selections==1 && launches==2 && !success);
    choice="cancel\n";assert(!run(10,0) && launches==1 && !notices);
    choice="relative/WorkBuddy.app\n";assert(run(10,0)==10 && launches==1);
    choice="/Applications/WorkBuddy.txt\n";assert(run(10,0)==10 && launches==1);
    for(int i=11;i<=17;i++){
        assert(run(i,0)==i && launches==1 && notices==1 && !success && !selections);
        assert(strstr(shown,"安装反馈") && !strstr(shown,REQUEST));
        if(i==16)assert(strstr(title,"停用"));
    }
    assert(run(27,0)==15 && !strstr(shown,"安装反馈") && !success);
    assert(run(-1,0)==15 && !success);
    spawn_failed=1;assert(run(0,0)==15 && !success);spawn_failed=0;
    char long_output[8192];memset(long_output,'x',sizeof long_output-1);long_output[sizeof long_output-1]=0;
    detail=long_output;assert(!run(0,0) && success && !strstr(shown,"xxx"));
    missing=X_OK;assert(run(0,0)==12 && !launches && !confirmations);
    missing=R_OK;assert(run(0,0)==12 && !launches && !confirmations);
    missing=0;swapped=1;assert(run(0,0)==12 && !launches && !confirmations);
    puts("Installer checks passed");
    return 0;
}
`;

test('simulated Finder handles cancellation, host selection, Rosetta, clean environments and every receipt',
  {skip:!compiler,timeout:150000},()=>{
    const work=mkdtempDisposableSync(path.join(tmpdir(),'ineln-installer-test-'));
    try{
      const file=path.join(work.path,'fixture.c');
      const exe=path.join(work.path,process.platform==='win32'?'fixture.exe':'fixture');
      writeFileSync(file,harness);
      const options={cwd:work.path,windowsHide:true,encoding:'utf8',timeout:120000};
      const build=spawnSync(compiler,['cc','-O2','-std=c11','-Wall','-Wextra','-Werror',
        '-I',path.dirname(source),file,'-o',exe],options);
      assert.equal(build.status,0,build.stderr);
      const result=spawnSync(exe,[],{...options,timeout:10000});
      assert.equal(result.status,0,result.stderr);
      assert.match(result.stdout,/Installer checks passed/);
    } finally { work.remove(); }
  });
