// Compile this file alone. All Darwin calls below are in-memory test doubles.
#ifdef NDEBUG
#undef NDEBUG
#endif
#include <assert.h>
#include <errno.h>
#include <setjmp.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#define INELN_LAUNCHER_TEST
#define NATIVE_ARM arm
#define PATH_MAX 1024
#define CONTENTS "/private/临时 甲's (2)/鹰谷记录.app/Contents"
#define APP CONTENTS "/Resources/app"
#define ENTRY APP "/src/desktop.mjs"
#define HOME_DIR "/Users/纸卡 A"
#define TEMP_DIR "/private/var/folders/synthetic/"
#define S_ISREG(mode) ((mode) == 1)
#define WIFEXITED(status) ((status) >= 0)
#define WEXITSTATUS(status) (status)
enum { X_OK = 1, R_OK = 4, O_RDWR = 2, POSIX_SPAWN_SETSID = 8, POSIX_SPAWN_CLOEXEC_DEFAULT = 16,
       WNOHANG = 1, _CS_DARWIN_USER_TEMP_DIR = 100, NODE_PID = 23, ALERT_PID = 42 };
typedef int pid_t, posix_spawnattr_t, posix_spawn_file_actions_t;
struct stat { int st_mode; };
struct passwd { const char *pw_dir; };
static struct passwd account = {HOME_DIR};
static int arm, translated, missing, swapped, initial_error, exit_code, ticks, starts, checks, alerted;
static int interrupted, never_exits, read_temp, mask, changed;
static const char *alert_message, *cpu;
static jmp_buf check_target;

static int sysctlbyname(const char *key, void *out, size_t *n, void *in, size_t m) {
    assert(!arm && !strcmp(key, "sysctl.proc_translated") && *n == sizeof(int) && !in && !m);
    *(int *)out = translated;
    return translated < 0 ? -1 : 0;  // Unavailable on older Intel systems.
}
static void umask(int value) { mask = value; }
static int geteuid(void) { return 501; }
static struct passwd *getpwuid(int uid) { assert(uid == 501); return &account; }
static size_t confstr(int key, char *out, size_t count) {
    assert(key == _CS_DARWIN_USER_TEMP_DIR && count >= sizeof TEMP_DIR);
    if (!read_temp) return 0;
    memcpy(out, TEMP_DIR, sizeof TEMP_DIR);
    return sizeof TEMP_DIR;
}
#define _NSGetExecutablePath fake_executable
static int fake_executable(char *out, uint32_t *size) {
    assert(*size >= sizeof "/alias");
    memcpy(out, "/alias", sizeof "/alias");
    return 0;
}
static char *realpath(const char *file, char *out) {
    const char *source = !strcmp(file, "/alias") ? CONTENTS "/MacOS/InELN" :
                         swapped && !strcmp(file, ENTRY) ? "/other/desktop.mjs" : file;
    assert(strlen(source) < PATH_MAX);
    memcpy(out, source, strlen(source) + 1);
    return out;
}
static int stat(const char *file, struct stat *info) {
    assert(!strcmp(file, ENTRY) || !strcmp(file, cpu));
    info->st_mode = 1;
    return 0;
}
static int access(const char *file, int mode) {
    assert(mode == (!strcmp(file, ENTRY) ? R_OK : X_OK));
    return missing == mode ? -1 : 0;
}
static int chdir(const char *dir) { assert(!strcmp(dir, APP)); changed = 1; return 0; }
static int posix_spawnattr_init(int *p) { *p = 0; return 0; }
static int posix_spawnattr_setflags(int *p, int flags) { *p = flags; return 0; }
static int posix_spawnattr_destroy(int *p) { *p = 0; return 0; }
static int posix_spawn_file_actions_init(int *p) { *p = 0; return 0; }
static int posix_spawn_file_actions_addopen(int *p, int fd, const char *path, int flags, int mode) {
    assert(!*p && fd == 0 && !strcmp(path, "/dev/null") && flags == O_RDWR && !mode);
    *p = 1;
    return 0;
}
static int posix_spawn_file_actions_adddup2(int *p, int from, int to) {
    assert(from == 0 && to == *p);
    ++*p;
    return 0;
}
static int posix_spawn_file_actions_destroy(int *p) { *p = 0; return 0; }
static void verify_node(const char *file, char *const args[], char *const env[], int check) {
    assert(mask == 077 && changed && !strcmp(file, cpu) && !strcmp(args[0], file));
    assert(!strcmp(args[1], "--disable-warning=ExperimentalWarning") && !strcmp(args[2], ENTRY));
    if (check) assert(!strcmp(args[3], "--self-check") && !args[4]);
    else assert(!args[3]);
    assert(!strcmp(env[0], "PATH=/usr/bin:/bin:/usr/sbin:/sbin") && !strcmp(env[1], "LANG=en_US.UTF-8"));
    assert(!strcmp(env[2], "HOME=" HOME_DIR));
    if (read_temp) assert(!strcmp(env[3], "TMPDIR=" TEMP_DIR) && !env[4]);
    else assert(!env[3]);
}
static int execve(const char *file, char *const args[], char *const env[]) {
    verify_node(file, args, env, 1);
    ++checks;
    longjmp(check_target, 1);
}
static int posix_spawn(int *pid, const char *file, const int *actions, const int *attr,
                       char *const args[], char *const env[]) {
    assert(*actions == 3 && *attr == (POSIX_SPAWN_SETSID | POSIX_SPAWN_CLOEXEC_DEFAULT));
    if (!strcmp(file, "/usr/bin/osascript")) {
        assert(!strcmp(args[1], "-e") && strstr(args[2], "display alert") && !args[4]);
        assert(!strstr(args[3], HOME_DIR) && !strstr(args[3], CONTENTS));
        ++alerted;
        alert_message = args[3];
        *pid = ALERT_PID;
        return 0;
    }
    verify_node(file, args, env, 0);
    ++starts;
    *pid = NODE_PID;
    return initial_error;
}
static int usleep(unsigned time) { assert(time == 250000); ++ticks; return 0; }
static int waitpid(int pid, int *status, int flags) {
    if (pid == ALERT_PID) { assert(!status && !flags); return pid; }
    assert(pid == NODE_PID && status && flags == WNOHANG);
    if (interrupted) { interrupted = 0; errno = EINTR; return -1; }
    if (never_exits) return 0;
    *status = exit_code;
    return pid;
}

#define main launcher_main
#include "../../launcher/macos/Launcher.c"
#undef main

static int run(int check) {
    char *args[] = {"ignored", check ? "--self-check" : "-psn_0_0", "--ignored", NULL};
    mask = changed = ticks = starts = checks = alerted = 0;
    alert_message = "";
    cpu = arm || translated == 1 ? CONTENTS "/Resources/runtime/arm64/node" : CONTENTS "/Resources/runtime/x64/node";
    if (setjmp(check_target)) return 7; // A successful exec replaces the launcher.
    return launcher_main(check == 1 ? 2 : 3, args);
}

int main(void) {
    for (int hardware = 0; hardware < 3; ++hardware) {
        arm = hardware == 0;
        translated = hardware == 1 ? 1 : -1;
        read_temp = hardware != 2;
        assert(run(1) == 7 && checks == 1 && !starts && !alerted);
        never_exits = 1;
        assert(!run(0) && starts == 1 && ticks == 24 && !alerted);
        never_exits = 0;
    }
    assert(run(2) == 2 && !starts && !checks && !alerted);
    interrupted = 1;
    assert(run(0) == 0 && !interrupted && !alerted);
    exit_code = 3;
    assert(run(0) == 1 && alerted == 1 && strstr(alert_message, "记录库"));
    exit_code = 1;
    assert(run(0) == 1 && alerted == 1 && strstr(alert_message, "默认浏览器"));
    exit_code = -1;
    assert(run(0) == 1 && alerted == 1);
    initial_error = 1;
    assert(run(0) == 1 && alerted == 1 && ticks == 0);
    initial_error = 0;
    missing = X_OK;
    assert(run(0) == 1 && !starts && alerted == 1 && strstr(alert_message, "不完整"));
    missing = R_OK;
    assert(run(0) == 1 && !starts && alerted == 1);
    missing = 0;
    swapped = 1;
    assert(run(0) == 1 && !starts && alerted == 1);
    puts("Synthetic macOS launcher checks passed");
    return 0;
}
