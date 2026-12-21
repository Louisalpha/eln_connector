using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

[assembly: AssemblyTitle("鹰谷记录 · WorkBuddy 插件安装")]
[assembly: AssemblyProduct("鹰谷记录")]
[assembly: AssemblyDescription("为当前 Windows 用户安装鹰谷记录插件")]

internal sealed class InstallResult
{
    internal readonly int Code;
    internal readonly string Text;
    internal bool CleanupFailed;
    internal InstallResult(int code, string text = "") { Code = code; Text = text; }
}

internal static class Installer
{
    private const int MiB = 1024 * 1024;
    private static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);

    [StructLayout(LayoutKind.Sequential)]
    private struct SecurityAttributes
    {
        public int Length;
        public IntPtr Descriptor;
        public int InheritHandle;
    }

    [DllImport("kernel32.dll", EntryPoint = "CreateDirectoryW", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern bool CreatePrivateDirectory(string path, ref SecurityAttributes attributes);

    private static bool LocalPath(string path)
    {
        return !String.IsNullOrEmpty(path) && Regex.IsMatch(path, @"^[A-Za-z]:\\") &&
            path.IndexOf(':', 2) < 0 && path.IndexOf('"') < 0 &&
            String.Equals(Path.GetFullPath(path), path, StringComparison.OrdinalIgnoreCase) &&
            new DriveInfo(Path.GetPathRoot(path)).DriveType != DriveType.Network;
    }

    private static void CheckDirectory(string path)
    {
        for (var dir = new DirectoryInfo(path); dir != null; dir = dir.Parent)
            if (!dir.Exists || (dir.Attributes & FileAttributes.ReparsePoint) != 0)
                throw new IOException();
    }

    // Supply the protected DACL at creation time. CreateDirectoryW must create
    // this exact, fresh directory. A pre-existing path is never ours to remove.
    private static string CreateWorkspace()
    {
        string parent = Path.GetTempPath();
        if (!LocalPath(parent)) throw new IOException();
        CheckDirectory(parent);
        string root = Path.Combine(parent, "InELN-" + Guid.NewGuid().ToString("N"));
        SecurityIdentifier sid;
        using (var identity = WindowsIdentity.GetCurrent()) sid = identity.User;
        var security = new DirectorySecurity();
        security.SetOwner(sid);
        security.SetAccessRuleProtection(true, false);
        security.AddAccessRule(new FileSystemAccessRule(sid, FileSystemRights.FullControl,
            InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
            PropagationFlags.None, AccessControlType.Allow));
        var handle = GCHandle.Alloc(security.GetSecurityDescriptorBinaryForm(), GCHandleType.Pinned);
        try
        {
            var attrs = new SecurityAttributes { Length = Marshal.SizeOf(typeof(SecurityAttributes)),
                Descriptor = handle.AddrOfPinnedObject() };
            if (!CreatePrivateDirectory(root, ref attrs)) throw new IOException();
        }
        finally { handle.Free(); }
        return root;
    }

    private static void CheckPrivacy(string root)
    {
        CheckDirectory(root);
        var acl = Directory.GetAccessControl(root);
        SecurityIdentifier sid;
        using (var identity = WindowsIdentity.GetCurrent()) sid = identity.User;
        if (!acl.AreAccessRulesProtected || !sid.Equals(acl.GetOwner(typeof(SecurityIdentifier))))
            throw new IOException();
        foreach (FileSystemAccessRule rule in acl.GetAccessRules(true, true, typeof(SecurityIdentifier)))
            if (!sid.Equals(rule.IdentityReference)) throw new IOException();
    }

    private static void RemoveWorkspace(string root)
    {
        CheckDirectory(root);
        foreach (string file in Directory.GetFileSystemEntries(root))
        {
            var attr = File.GetAttributes(file);
            if ((attr & FileAttributes.ReparsePoint) != 0) throw new IOException();
            if ((attr & FileAttributes.Directory) != 0) RemoveWorkspace(file);
            else File.Delete(file);
        }
        Directory.Delete(root);
    }

    private static string Destination(string root, string name, HashSet<string> paths)
    {
        if (name.Length > 140 || !(name.StartsWith("ineln/", StringComparison.Ordinal) ||
            name.StartsWith("setup/", StringComparison.Ordinal))) throw new InvalidDataException();
        string key = "";
        foreach (string part in name.Normalize().Split('/'))
        {
            if (part.Length == 0 || part.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0 ||
                part.EndsWith(".") || part.EndsWith(" ") ||
                Regex.IsMatch(part, @"^(?:CON|NUL|PRN|AUX|CONIN\$|CONOUT\$|CLOCK\$|(?:COM|LPT)[0-9¹²³])(?:[ .]|$)",
                    RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)) throw new InvalidDataException();
            if (key.Length > 0) paths.Add(key + "/");
            key = key.Length == 0 ? part : key + "/" + part;
            if (paths.Contains(key)) throw new InvalidDataException();
        }
        if (paths.Contains(key + "/") || !paths.Add(key)) throw new InvalidDataException();
        string dest = Path.GetFullPath(Path.Combine(root, name.Replace('/', '\\')));
        if (!dest.StartsWith(root + "\\", StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException();
        return dest;
    }

    private static void Extract(string root, Action<int> progress)
    {
        using (var stream = typeof(Installer).Assembly.GetManifestResourceStream("InELN.Payload.zip"))
        {
            if (stream == null || stream.Length < 22 || stream.Length > 128L * MiB) throw new InvalidDataException();
            using (var sha = SHA256.Create())
                if (BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "") != Payload.Sha256)
                    throw new InvalidDataException();
            stream.Position = 0;
            progress(12);
            using (var zip = new ZipArchive(stream, ZipArchiveMode.Read, false, Utf8))
            {
                if (zip.Entries.Count > 1024) throw new InvalidDataException();
                var paths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                var files = new List<string>();
                long total = 0, written = 0;
                bool node = false, entry = false;
                foreach (var item in zip.Entries)
                {
                    if (item.Length < 0 || item.Length > 192L * MiB || (total += item.Length) > 256L * MiB)
                        throw new InvalidDataException();
                    files.Add(Destination(root, item.FullName, paths));
                    if (item.FullName == "ineln/runtime/node.exe" && item.Length > 0) node = true;
                    if (item.FullName == "setup/install.mjs" && item.Length > 0) entry = true;
                }
                if (!node || !entry) throw new InvalidDataException();
                var buffer = new byte[81920];
                int index = 0, last = 12;
                foreach (var item in zip.Entries)
                {
                    string file = files[index++];
                    string folder = Path.GetDirectoryName(file);
                    Directory.CreateDirectory(folder);
                    CheckDirectory(folder);
                    using (var source = item.Open())
                    using (var target = new FileStream(file, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                    {
                        int count;
                        while ((count = source.Read(buffer, 0, buffer.Length)) > 0)
                        {
                            if (target.Position + count > item.Length) throw new InvalidDataException();
                            target.Write(buffer, 0, count);
                            written += count;
                            int percent = 12 + (int)(written * 64 / total);
                            if (percent != last) progress(last = percent);
                        }
                        if (target.Position != item.Length) throw new InvalidDataException();
                    }
                }
            }
        }
    }

    private static InstallResult Install(string root, string app)
    {
        string entry = Path.Combine(root, @"setup\install.mjs");
        var start = new ProcessStartInfo {
            FileName = Path.Combine(root, @"ineln\runtime\node.exe"),
            Arguments = "--disable-warning=ExperimentalWarning \"" + entry + "\"",
            WorkingDirectory = root, UseShellExecute = false, CreateNoWindow = true,
            WindowStyle = ProcessWindowStyle.Hidden, ErrorDialog = false,
            RedirectStandardOutput = true, RedirectStandardError = true
        };
        if (app != null)
        {
            if (!LocalPath(app) || !String.Equals(Path.GetFileName(app), "WorkBuddy.exe", StringComparison.OrdinalIgnoreCase) ||
                !File.Exists(app)) return new InstallResult(10);
            start.Arguments += " --app \"" + app + "\"";
        }
        var env = start.EnvironmentVariables;
        env.Clear();
        foreach (string key in new[] { "SystemRoot", "WINDIR", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
            "HOMEDRIVE", "HOMEPATH", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "WORKBUDDY_CONFIG_DIR" })
        {
            string value = Environment.GetEnvironmentVariable(key);
            if (!String.IsNullOrEmpty(value)) env[key] = value;
        }
        env["PATH"] = Environment.SystemDirectory + ";" + Environment.GetEnvironmentVariable("SystemRoot");
        env["TEMP"] = env["TMP"] = root;
        using (var child = Process.Start(start))
        {
            var errors = child.StandardError.BaseStream.CopyToAsync(Stream.Null);
            var output = child.StandardOutput.BaseStream;
            var bytes = new byte[1024];
            int length = 0, n;
            while (length < bytes.Length && (n = output.Read(bytes, length, bytes.Length - length)) > 0)
                length += n;
            output.CopyTo(Stream.Null);
            child.WaitForExit();
            errors.GetAwaiter().GetResult();
            string text = "";
            if (length < bytes.Length)
            {
                try { text = Utf8.GetString(bytes, 0, length).Trim(); }
                catch (DecoderFallbackException) {}
            }
            if (text.Length > 200 || !Regex.IsMatch(text, @"[\u3400-\u9fff]") ||
                Regex.IsMatch(text, @"[\\/\x00-\x1f\x7f]|[a-zA-Z]:|api[_ -]?key|password|secret|token", RegexOptions.IgnoreCase))
                text = "";
            int code = child.ExitCode;
            return code == 0 || (code >= 10 && code <= 17) ? new InstallResult(code, text) : new InstallResult(19);
        }
    }

    internal static InstallResult Run(bool confirmed, Func<string> choose, Action<int> progress)
    {
        if (!confirmed) return new InstallResult(2);
        string root = null;
        var result = new InstallResult(19);
        try
        {
            root = CreateWorkspace();
            CheckPrivacy(root);
            Extract(root, progress);
            progress(80);
            result = Install(root, null);
            if (result.Code == 10)
            {
                string app = choose();
                if (String.IsNullOrEmpty(app)) result = new InstallResult(2);
                else { progress(87); result = Install(root, app); }
            }
        }
        catch (InvalidDataException) { result = new InstallResult(12); }
        catch (Exception) { result = new InstallResult(19); }
        finally
        {
            try { progress(96); } catch (InvalidOperationException) { /* The window is closing. */ }
            if (root != null)
            {
                for (int attempt = 0; attempt < 4; ++attempt)
                {
                    try { RemoveWorkspace(root); break; }
                    catch (Exception)
                    {
                        if (attempt == 3) result.CleanupFailed = true;
                        else Thread.Sleep(120);
                    }
                }
            }
        }
        progress(100);
        return result;
    }
}

internal sealed class SetupWindow : Form
{
    private const string Instruction = "请调用「鹰谷记录」插件，用侧栏打开鹰谷待审。";
    private const int WidthInside = 442;
    private readonly Label heading = new Label(), message = new Label(), hint = new Label();
    private readonly Button main = new Button(), other = new Button();
    private readonly ProgressBar bar = new ProgressBar();
    private readonly Panel commandBox = new Panel();
    private readonly TextBox instruction = new TextBox();
    private readonly BackgroundWorker task = new BackgroundWorker { WorkerReportsProgress = true };
    private bool running, finished;
    private int outcome = 2;

    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();

    private SetupWindow()
    {
        // Delay the first DPI pass until the controls exist. Otherwise 200%
        // scaling can double the font but leave the command and buttons at 96 dpi.
        SuspendLayout();
        Text = "鹰谷记录 · WorkBuddy 插件";
        Icon = Icon.ExtractAssociatedIcon(Assembly.GetExecutingAssembly().Location);
        Font = new Font("Microsoft YaHei UI", 10);
        ForeColor = Color.FromArgb(27, 49, 50);
        BackColor = Color.White;
        AutoScaleDimensions = new SizeF(96, 96);
        AutoScaleMode = AutoScaleMode.Dpi;
        AutoSize = true;
        AutoSizeMode = AutoSizeMode.GrowAndShrink;
        StartPosition = FormStartPosition.CenterScreen;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = MinimizeBox = false;
        var body = new FlowLayoutPanel { AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink,
            FlowDirection = FlowDirection.TopDown, WrapContents = false, Padding = new Padding(26, 22, 26, 20) };
        Controls.Add(body);
        foreach (var label in new[] { heading, message, hint })
        {
            label.AutoSize = true;
            label.MaximumSize = new Size(WidthInside, 0);
            label.Margin = new Padding(0, 0, 0, 15);
            label.UseMnemonic = false;
        }
        heading.Font = new Font(Font.FontFamily, 15, FontStyle.Bold);
        heading.Text = "为 WorkBuddy 安装鹰谷记录";
        message.Text = "仅安装到当前 Windows 账户，无需管理员权限。\n已有插件会更新，原有记录库会保留。";
        bar.Width = WidthInside;
        bar.Height = 8;
        bar.Margin = new Padding(0, 2, 0, 15);
        commandBox.Size = new Size(WidthInside, 44);
        commandBox.BackColor = Color.FromArgb(235, 247, 244);
        commandBox.Margin = new Padding(0, 0, 0, 12);
        commandBox.Padding = new Padding(12, 12, 12, 0);
        instruction.Dock = DockStyle.Top;
        instruction.BorderStyle = BorderStyle.None;
        instruction.ReadOnly = true;
        instruction.Text = Instruction;
        instruction.BackColor = commandBox.BackColor;
        instruction.ForeColor = Color.FromArgb(6, 92, 83);
        commandBox.Controls.Add(instruction);
        hint.Font = new Font(Font.FontFamily, 9);
        hint.ForeColor = Color.FromArgb(68, 86, 85);
        hint.Text = "首次连接按提示确认。如果仍显示旧版，请完全退出 WorkBuddy 后重开。";
        bar.Visible = commandBox.Visible = hint.Visible = false;
        var buttons = new FlowLayoutPanel { Width = WidthInside, Height = 38, WrapContents = false,
            FlowDirection = FlowDirection.RightToLeft, Margin = new Padding(0, 8, 0, 0) };
        foreach (var button in new[] { main, other })
        {
            button.Size = new Size(106, 36);
            button.FlatStyle = FlatStyle.Flat;
            button.Margin = new Padding(10, 0, 0, 0);
            buttons.Controls.Add(button);
        }
        main.BackColor = Color.FromArgb(6, 107, 96);
        main.ForeColor = Color.White;
        main.FlatAppearance.BorderSize = 0;
        main.Text = "安装";
        other.Text = "取消";
        other.FlatAppearance.BorderColor = Color.FromArgb(181, 200, 197);
        body.Controls.AddRange(new Control[] { heading, message, commandBox, hint, bar, buttons });
        AcceptButton = main;
        CancelButton = other;
        main.Click += delegate { if (finished) Close(); else BeginInstall(); };
        other.Click += delegate {
            if (!finished) { Close(); return; }
            try { Clipboard.SetText(Instruction); other.Text = "已复制"; }
            catch (ExternalException) { instruction.Focus(); instruction.SelectAll(); other.Text = "请按 Ctrl+C"; }
        };
        FormClosing += delegate(object sender, FormClosingEventArgs e) {
            if (running && e.CloseReason == CloseReason.UserClosing) e.Cancel = true;
        };
        task.DoWork += delegate(object sender, DoWorkEventArgs e) {
            e.Result = Installer.Run(true, delegate { return (string)Invoke(new Func<string>(ChooseApp)); }, task.ReportProgress);
        };
        task.ProgressChanged += delegate(object sender, ProgressChangedEventArgs e) {
            int n = bar.Value = e.ProgressPercentage;
            if (n >= 96) message.Text = "正在清理本次安装的临时文件…";
            else if (n >= 80) message.Text = "正在安装到当前用户的 WorkBuddy…";
            else message.Text = "正在解压插件和运行环境…";
        };
        task.RunWorkerCompleted += delegate(object sender, RunWorkerCompletedEventArgs e) {
            Complete(e.Error == null ? (InstallResult)e.Result : new InstallResult(19));
        };
        ResumeLayout(false);
        PerformLayout();
    }

    private void BeginInstall()
    {
        if (running) return;
        running = true;
        main.Enabled = other.Enabled = false;
        main.Text = "安装中";
        heading.Text = "正在安装鹰谷记录";
        message.Text = "正在核对安装文件…";
        bar.Visible = true;
        task.RunWorkerAsync();
    }

    private string ChooseApp()
    {
        message.Text = "没有自动找到 WorkBuddy，请选择 WorkBuddy.exe。";
        using (var picker = new OpenFileDialog { Title = message.Text, FileName = "WorkBuddy.exe",
            Filter = "WorkBuddy 应用程序|WorkBuddy.exe", CheckFileExists = true, RestoreDirectory = true })
            return picker.ShowDialog(this) == DialogResult.OK ? picker.FileName : null;
    }

    private void Complete(InstallResult result)
    {
        running = false;
        finished = true;
        outcome = result.Code;
        bool ready = outcome == 0;
        bar.Visible = false;
        heading.Text = ready ? "鹰谷记录已安装" : outcome == 2 ? "已取消安装" :
            outcome == 16 ? "插件已安装，仍保持停用" : outcome == 15 ? "请检查安装结果" :
            outcome == 17 ? "安装正在进行" : "安装未完成";
        string fallback;
        switch (outcome)
        {
            case 0: fallback = ""; break;
            case 2: fallback = "需要时可以重新打开安装器。"; break;
            case 10: fallback = "未找到 WorkBuddy。请先确认已安装 WorkBuddy。"; break;
            case 11: fallback = "当前 WorkBuddy 版本不兼容，请更新后重试。"; break;
            case 12: fallback = "安装文件不完整，请重新获取完整安装包。"; break;
            case 13: fallback = "已有插件与本次安装冲突，请保留原文件并联系分发者。"; break;
            case 14: fallback = "已恢复原有插件来源。请稍后重试。"; break;
            case 15: fallback = "请核对 WorkBuddy 中的插件状态，再决定是否重试。"; break;
            case 16: fallback = "需要使用时，请在 WorkBuddy 的插件管理中启用鹰谷记录。"; break;
            case 17: fallback = "请等待当前安装结束。"; break;
            default: fallback = "请检查安装文件、可用磁盘空间和当前账户的临时目录权限。"; break;
        }
        string text = String.IsNullOrEmpty(result.Text) ? fallback : result.Text;
        if (ready && (text == "安装完成。" || text == "安装成功。")) text = "";
        if (result.CleanupFailed) text += "\n本次安装的临时文件未能全部清理。";
        if (ready) text = (text.Length == 0 ? "" : text.Trim() + "\n\n") + "在 WorkBuddy 新对话中发送";
        message.Text = text.Trim();
        main.Enabled = true;
        main.Text = ready ? "完成" : "关闭";
        CancelButton = main;
        commandBox.Visible = hint.Visible = other.Visible = other.Enabled = ready;
        other.DialogResult = DialogResult.None;
        other.Text = "复制指令";
        main.Focus();
        CenterToScreen();
    }

    [STAThread]
    private static int Main()
    {
        SetProcessDPIAware();
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        using (var window = new SetupWindow())
        {
            Application.Run(window);
            return window.outcome;
        }
    }
}
