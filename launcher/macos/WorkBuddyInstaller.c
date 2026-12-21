// Finder entry for the WorkBuddy installer. Standard Additions provide the
// dialogs. No script interpolates a filename or an installer response.
#ifndef _DARWIN_C_SOURCE
#define _DARWIN_C_SOURCE 1
#endif
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#ifndef INELN_INSTALLER_TEST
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
#define OSA "/usr/bin/osascript"
#define MAX_REPORT 4096
#define REQUEST "请调用「鹰谷记录」插件，用侧栏打开鹰谷待审。"

static char confirm_script[] =
    "activate\n"
    "try\n"
    "display alert \"安装鹰谷记录插件？\" message \"为当前用户安装或更新 WorkBuddy 插件。安装不会上传实验记录。\" "
    "buttons {\"取消\", \"安装\"} default button 2 cancel button 1\n"
    "return \"install\"\n"
    "on error number -128\nreturn \"cancel\"\nend try";

static char choose_script[] =
    "activate\n"
    "try\n"
    "set chosenApp to choose file with prompt \"没有自动找到 WorkBuddy。请选择 WorkBuddy.app。\" "
    "of type {\"com.apple.application-bundle\"} default location (path to applications folder)\n"
    "return POSIX path of chosenApp\n"
    "on error number -128\nreturn \"cancel\"\nend try";

static char success_script[] =
    "on run argv\nactivate\n"
    "display alert (item 1 of argv) message (item 2 of argv) "
    "buttons {\"复制指令\", \"完成\"} default button 2\n"
    "if (button returned of result) is \"复制指令\" then set the clipboard to \"" REQUEST "\"\n"
    "end run";

static char notice_script[] =
    "on run argv\nactivate\n"
    "display alert (item 1 of argv) message (item 2 of argv) as warning "
    "buttons {\"好\"} default button 1\nend run";

static int apple_silicon(void) {
    if (NATIVE_ARM) return 1;
    int translated = 0;
    size_t size = sizeof translated;
    return sysctlbyname("sysctl.proc_translated", &translated, &size, NULL, 0) == 0 && translated == 1;
}

static int join(char *out, size_t size, const char *a, const char *b) {
    int length = snprintf(out, size, "%s%s", a, b);
    return length > 0 && (size_t)length < size;
}

static int regular(const char *file, int mode) {
    char resolved[PATH_MAX];
    struct stat info;
    return realpath(file, resolved) && !strcmp(file, resolved) &&
        !stat(file, &info) && S_ISREG(info.st_mode) && !access(file, mode);
}

// Drain stdout before waiting, even when the helper exceeds the display
// limit. Never mix in stderr (it can contain machine-specific diagnostics).
static int invoke(char *const args[], char *const env[], char *output, size_t capacity) {
    output[0] = '\0';
    int fds[2];
    if (pipe(fds)) return -1;
    pid_t child;
    posix_spawnattr_t attr;
    posix_spawn_file_actions_t actions;
    int started = 0;
    if (!posix_spawnattr_init(&attr)) {
        if (!posix_spawn_file_actions_init(&actions)) {
            started = !posix_spawnattr_setflags(&attr, POSIX_SPAWN_CLOEXEC_DEFAULT) &&
                !posix_spawn_file_actions_addopen(&actions, 0, "/dev/null", O_RDWR, 0) &&
                !posix_spawn_file_actions_adddup2(&actions, fds[1], 1) &&
                !posix_spawn_file_actions_adddup2(&actions, 0, 2) &&
                !posix_spawn(&child, args[0], &actions, &attr, args, env);
            posix_spawn_file_actions_destroy(&actions);
        }
        posix_spawnattr_destroy(&attr);
    }
    close(fds[1]);
    if (!started) { close(fds[0]); return -1; }
    char bytes[512];
    size_t used = 0;
    int valid = 1;
    for (;;) {
        ssize_t count = read(fds[0], bytes, sizeof bytes);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) { if (count < 0) valid = 0; break; }
        if ((size_t)count >= capacity - used || memchr(bytes, '\0', (size_t)count)) valid = 0;
        if (valid) {
            memcpy(output + used, bytes, (size_t)count);
            used += (size_t)count;
        }
    }
    close(fds[0]);
    while (used && (output[used-1] == '\n' || output[used-1] == '\r')) --used;
    output[valid ? used : 0] = '\0';
    int status;
    pid_t result;
    do { result = waitpid(child, &status, 0); } while (result < 0 && errno == EINTR);
    return result == child && WIFEXITED(status) ? WEXITSTATUS(status) : -1;
}

static int report(int code, const char *detail) {
    static const struct { char *title; char *fallback; } notices[] = {
        {"未找到 WorkBuddy", "请确认已安装 WorkBuddy，再重新打开安装器。"},
        {"此版本的 WorkBuddy 暂不兼容", "请检查 WorkBuddy 的版本，再重新安装插件。"},
        {"安装包不完整", "请从原始 ZIP 重新解压整个安装应用。"},
        {"现有插件需要核对", "请先核对 WorkBuddy 中的同名插件。"},
        {"安装未完成", "已恢复安装前的状态。"},
        {"安装需要处理", "请检查 WorkBuddy 中的插件状态，再决定是否重试。"},
        {"已保留插件的停用状态", "需要使用时，请在 WorkBuddy 中启用「鹰谷记录」。"},
        {"暂时无法安装", "请等待正在运行的任务结束后重试。"},
    };
    char message[MAX_REPORT + 512];
    char *title;
    if (!code) {
        title = "鹰谷记录已就绪";
        const char *guide = "在 WorkBuddy 新对话中发送\n" REQUEST
                            "\n\n首次连接按提示确认。如果仍显示旧版，请完全退出 WorkBuddy 后重开。";
        snprintf(message, sizeof message, "%s%s%s", detail, *detail ? "\n\n" : "", guide);
    } else {
        if (code < 10 || code > 17) { code = 15; detail = ""; }
        title = notices[code-10].title;
        snprintf(message, sizeof message, "%s", *detail ? detail : notices[code-10].fallback);
    }
    char *args[] = {OSA, "-e", code ? notice_script : success_script, title, message, NULL};
    char *env[] = {SYSTEM_PATH, UTF8_LANG, NULL};
    char ignored[64];
    invoke(args, env, ignored, sizeof ignored);
    return code;
}

int main(void) {
    umask(077);
    // Resolve the currently running bundle, including Finder translocation.
    char raw[PATH_MAX], root[PATH_MAX], resources[PATH_MAX], node[PATH_MAX], entry[PATH_MAX];
    uint32_t size = sizeof raw;
    if (_NSGetExecutablePath(raw, &size) || !realpath(raw, root)) return report(12, "");
    const char tail[] = "/Contents/MacOS/InELNInstall";
    size_t len = strlen(root), suffix = sizeof tail - 1;
    if (len <= suffix || strcmp(root + len - suffix, tail)) return report(12, "");
    root[len - suffix] = '\0';
    if (!join(resources, sizeof resources, root, "/Contents/Resources") ||
        !join(node, sizeof node, resources, apple_silicon() ?
              "/ineln/runtime/arm64/node" : "/ineln/runtime/x64/node") ||
        !join(entry, sizeof entry, resources, "/setup/install.mjs") ||
        !regular(node, X_OK) || !regular(entry, R_OK) || chdir(resources)) return report(12, "");

    // Use an allowlist instead of inheriting NODE_OPTIONS, loader variables
    // or Finder arguments. A custom WorkBuddy profile belongs to this user.
    const struct passwd *user = getpwuid(geteuid());
    char home[PATH_MAX+8], temp[PATH_MAX+8] = "TMPDIR=", profile[PATH_MAX+32];
    if (!user || !user->pw_dir || user->pw_dir[0] != '/' || !join(home, sizeof home, "HOME=", user->pw_dir))
        return report(15, "无法确认当前用户的主目录。");
    char *env[] = {SYSTEM_PATH, UTF8_LANG, home, NULL, NULL, NULL};
    size_t next = 3, space = sizeof temp - 7;
    size_t needed = confstr(_CS_DARWIN_USER_TEMP_DIR, temp + 7, space);
    if (needed && needed <= space && temp[7] == '/') env[next++] = temp;
    const char *config = getenv("WORKBUDDY_CONFIG_DIR");
    if (config && *config) {
        if (!join(profile, sizeof profile, "WORKBUDDY_CONFIG_DIR=", config))
            return report(15, "WorkBuddy 的配置目录过长。");
        env[next] = profile;
    }

    char response[PATH_MAX+2], detail[MAX_REPORT];
    char *dialog[] = {OSA, "-e", confirm_script, NULL};
    if (invoke(dialog, env, response, sizeof response) != 0)
        return report(15, "未能打开安装确认窗口，未开始安装。");
    if (!strcmp(response, "cancel")) return 0;
    if (strcmp(response, "install")) return report(15, "未收到安装确认，未开始安装。");
    char *command[] = {node, "--disable-warning=ExperimentalWarning", entry, NULL, NULL, NULL};
    int code = invoke(command, env, detail, sizeof detail);
    if (code == 10) {
        dialog[2] = choose_script;
        if (invoke(dialog, env, response, sizeof response) != 0) return report(10, detail);
        if (!strcmp(response, "cancel")) return 0;
        len = strlen(response);
        while (len && response[len-1] == '/') response[--len] = '\0';
        if (response[0] != '/' || len < 5 || strcmp(response + len - 4, ".app") ||
            strpbrk(response, "\r\n")) return report(10, "请选择 WorkBuddy.app。");
        command[3] = "--app";
        command[4] = response;
        code = invoke(command, env, detail, sizeof detail);
    }
    return report(code, detail);
}
