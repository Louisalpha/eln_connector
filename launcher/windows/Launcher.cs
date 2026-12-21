using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Windows.Forms;

[assembly: AssemblyTitle("鹰谷记录")]
[assembly: AssemblyProduct("鹰谷记录")]
[assembly: AssemblyDescription("鹰谷记录桌面启动器")]

internal static class Launcher
{
    private const string Incomplete = "启动文件不完整。请解压整个压缩包，再双击“鹰谷记录.exe”。移动程序时，请一起移动旁边的 resources 文件夹。";
    private const string Failed = "鹰谷记录未能启动。请在电脑上新建一个文件夹，把压缩包完整解压到里面，再双击“鹰谷记录.exe”重试。";
    private const string Library = "无法打开本机记录库。请确认原工作区仍在原位置、所在磁盘可用，且当前账号有读写权限。请保留原记录库和工作区绑定。";

    // Never consume command-line arguments, a system Node installation, or
    // a terminal's module hooks, TLS overrides and diagnostic logging options.
    private static void CleanEnvironment(ProcessStartInfo start)
    {
        var env = start.EnvironmentVariables;
        var names = new string[env.Count];
        env.Keys.CopyTo(names, 0);
        foreach (var name in names)
        {
            var key = name.ToUpperInvariant();
            if (key.StartsWith("NODE_", StringComparison.Ordinal) ||
                key.StartsWith("OPENSSL_", StringComparison.Ordinal) ||
                key == "SSLKEYLOGFILE" || key == "VSCODE_INSPECTOR_OPTIONS")
                env.Remove(name);
        }
    }

    internal static string Start(string root)
    {
        try
        {
            var node = Path.Combine(root, @"resources\runtime\node.exe");
            var entry = Path.Combine(root, @"resources\app\src\desktop.mjs");
            if (!File.Exists(node) || !File.Exists(entry)) return Incomplete;
            var start = new ProcessStartInfo
            {
                FileName = node,
                Arguments = "--disable-warning=ExperimentalWarning \"" + entry + "\"",
                WorkingDirectory = root,
                UseShellExecute = false,
                CreateNoWindow = true,
                WindowStyle = ProcessWindowStyle.Hidden,
                ErrorDialog = false
            };
            CleanEnvironment(start);
            using (var child = Process.Start(start))
            {
                // Dispose our process handle without stopping a running service.
                if (child == null) return Failed;
                if (child.WaitForExit(3000) && child.ExitCode != 0)
                    return child.ExitCode == 3 ? Library : Failed;
            }
            return null;
        }
        catch (Exception)
        {
            return Failed;
        }
    }

    [STAThread]
    private static int Main()
    {
        string error = Start(AppDomain.CurrentDomain.BaseDirectory);
        if (error == null) return 0;
        MessageBox.Show(error, "鹰谷记录", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        return 1;
    }
}
