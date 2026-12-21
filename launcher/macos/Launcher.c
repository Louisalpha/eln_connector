// Finder entry point for Contents/MacOS/InELN. Only libSystem is required.
#ifndef _DARWIN_C_SOURCE
#define _DARWIN_C_SOURCE 1
#endif
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#ifndef INELN_LAUNCHER_TEST
#include <fcntl.h>
#include <limits.h>
#include <mach-o/dyld.h>
#include <pwd.h>
#include <spawn.h>
#include <stdlib.h>
#include <sys/stat.h>
#include <sys/sysctl.h>
#include <sys/wait.h>
#include <unistd.h>
#if defined(__arm64__) || defined(__aarch64__)
#define NATIVE_ARM 1
#else
#define NATIVE_ARM 0
#endif
#endif

#define SYSTEM_PATH "PATH=/usr/bin:/bin:/usr/sbin:/sbin"
#define UTF8_LANG "LANG=en_US.UTF-8"

static int apple_silicon(void) {
    if (NATIVE_ARM) return 1;
    int translated = 0;
    size_t size = sizeof translated;
    return sysctlbyname("sysctl.proc_translated", &translated, &size, NULL, 0) == 0 &&
           translated == 1;
}

static int join(char *out, const char *prefix, const char *suffix) {
    int n = snprintf(out, PATH_MAX, "%s%s", prefix, suffix);
    return n > 0 && n < PATH_MAX;
}

static int regular(const char *file, int mode) {
    char actual[PATH_MAX];
    struct stat info;
    return realpath(file, actual) && !strcmp(file, actual) &&
           stat(file, &info) == 0 && S_ISREG(info.st_mode) && access(file, mode) == 0;
}

// A new session keeps the workbench alive when Finder releases this launcher.
// Do not inherit file descriptors or redirect output to a user's nohup.out.
static int detached(pid_t *pid, char *const args[], char *const env[]) {
    posix_spawnattr_t attr;
    posix_spawn_file_actions_t actions;
    if (posix_spawnattr_init(&attr)) return 0;
    int ok = 0;
    if (!posix_spawn_file_actions_init(&actions)) {
        ok = !posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETSID | POSIX_SPAWN_CLOEXEC_DEFAULT) &&
             !posix_spawn_file_actions_addopen(&actions, 0, "/dev/null", O_RDWR, 0) &&
             !posix_spawn_file_actions_adddup2(&actions, 0, 1) &&
             !posix_spawn_file_actions_adddup2(&actions, 0, 2) &&
             !posix_spawn(pid, args[0], &actions, &attr, args, env);
        posix_spawn_file_actions_destroy(&actions);
    }
    posix_spawnattr_destroy(&attr);
    return ok;
}

static int failure(int check, char *message) {
    if (check) {
        fprintf(stderr, "%s\n", message);
    } else {
        char *env[] = {SYSTEM_PATH, UTF8_LANG, NULL};
        char *args[] = {"/usr/bin/osascript", "-e",
            "on run argv\n"
            "display alert \"鹰谷记录未能启动\" message (item 1 of argv) "
            "as critical buttons {\"好\"} default button 1\n"
            "end run", message, NULL};
        pid_t alert;
        if (detached(&alert, args, env)) {
            while (waitpid(alert, NULL, 0) < 0 && errno == EINTR) {}
        }
    }
    return 1;
}

int main(int argc, char **argv) {
    umask(077);
    int check = argc > 1 && !strcmp(argv[1], "--self-check");
    if (check && argc != 2) return 2;

    char *incomplete = "应用文件不完整或缺少执行权限。请从原始 ZIP 重新解压整个应用，再双击“鹰谷记录”。";
    char *failed = "请确认已完整解压应用，并允许本机打开默认浏览器。仍无法启动时，请重新获取完整安装包。";
    char *library = "无法打开本机记录库。请检查原工作区、磁盘和访问权限，保留原记录库和工作区绑定。";

    // Finder may translocate the bundle. Resolve its actual location each time.
    char raw[PATH_MAX], contents[PATH_MAX], node[PATH_MAX], app[PATH_MAX], entry[PATH_MAX];
    uint32_t size = sizeof raw;
    if (_NSGetExecutablePath(raw, &size) || !realpath(raw, contents)) return failure(check, incomplete);
    const char tail[] = "/MacOS/InELN";
    size_t len = strlen(contents), suffix = sizeof tail - 1;
    if (len <= suffix || strcmp(contents + len - suffix, tail)) return failure(check, incomplete);
    contents[len - suffix] = '\0';
    if (!join(node, contents, apple_silicon() ? "/Resources/runtime/arm64/node" : "/Resources/runtime/x64/node") ||
        !join(app, contents, "/Resources/app") || !join(entry, app, "/src/desktop.mjs") ||
        !regular(node, X_OK) || !regular(entry, R_OK) || chdir(app))
        return failure(check, incomplete);

    // Never copy the caller's environment or forward Finder arguments to Node.
    char home[PATH_MAX], tmp[PATH_MAX] = "TMPDIR=";
    const struct passwd *user = getpwuid(geteuid());
    if (!user || !user->pw_dir || user->pw_dir[0] != '/' || !join(home, "HOME=", user->pw_dir))
        return failure(check, library);
    size_t available = sizeof tmp - 7;
    size_t needed = confstr(_CS_DARWIN_USER_TEMP_DIR, tmp + 7, available);
    char *env[] = {SYSTEM_PATH, UTF8_LANG, home,
        needed && needed <= available && tmp[7] == '/' ? tmp : NULL, NULL};
    char *args[] = {node, "--disable-warning=ExperimentalWarning", entry,
                    check ? "--self-check" : NULL, NULL};
    if (check) {
        // Keep the console streams and propagate the complete self-check status.
        execve(node, args, env);
        return failure(1, failed);
    }

    pid_t child;
    if (!detached(&child, args, env)) return failure(0, failed);
    // Allow the four-second LaunchServices handoff to report an early failure.
    for (int tick = 0; tick < 24; ++tick) {
        while (usleep(250000) < 0 && errno == EINTR) {}
        int status;
        pid_t result;
        do { result = waitpid(child, &status, WNOHANG); } while (result < 0 && errno == EINTR);
        if (!result) continue;
        if (result < 0 || !WIFEXITED(status)) return failure(0, failed);
        int code = WEXITSTATUS(status);
        return code == 0 ? 0 : failure(0, code == 3 ? library : failed);
    }
    return 0;
}
