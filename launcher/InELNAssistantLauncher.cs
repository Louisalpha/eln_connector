using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

internal static class InELNAssistantLauncher
{
    private static string FindBrowser()
    {
        string[] roots = { Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86),
            Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData) };
        string[] browsers = { @"Microsoft\Edge\Application\msedge.exe", @"Google\Chrome\Application\chrome.exe" };
        foreach (string relative in browsers)
            foreach (string root in roots)
                if (!String.IsNullOrEmpty(root) && File.Exists(Path.Combine(root, relative)))
                    return Path.Combine(root, relative);
        return null;
    }

    private static string ReadReady(string line)
    {
        if (String.IsNullOrEmpty(line)) throw new InvalidDataException();
        Dictionary<string, object> data = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(line);
        int port = Convert.ToInt32(data["port"]);
        string url = (string)data["url"];
        string prefix = "http://127.0.0.1:" + port.ToString(System.Globalization.CultureInfo.InvariantCulture) + "/?token=";
        if (!(data["ready"] is bool) || !(bool)data["ready"] || port < 1 || port > 65535 ||
            !url.StartsWith(prefix, StringComparison.Ordinal) || !Regex.IsMatch(url.Substring(prefix.Length), @"\A[0-9a-f]{64}\z"))
            throw new InvalidDataException();
        return url;
    }

    private static void CleanProfile(string profile)
    {
        if (profile == null) return;
        string full = Path.GetFullPath(profile);
        string parent = Path.GetFullPath(Path.GetTempPath()).TrimEnd(Path.DirectorySeparatorChar);
        if (!String.Equals(Path.GetDirectoryName(full), parent, StringComparison.OrdinalIgnoreCase) ||
            !Regex.IsMatch(Path.GetFileName(full), @"\AInELNAssistant-[a-f0-9]{32}\z")) return;
        for (int attempt = 0; attempt < 20; attempt++)
        {
            try { if (Directory.Exists(profile)) Directory.Delete(profile, true); return; }
            catch (IOException) { Thread.Sleep(250); }
            catch (UnauthorizedAccessException) { Thread.Sleep(250); }
        }
        MessageBox.Show("浏览器仍在使用临时配置目录。关闭浏览器后可删除：" + profile, "鹰谷实验记录助手");
    }

    private static void WaitForAppWindow(Process browser)
    {
        bool wasVisible = false;
        int missing = 0;
        while (!browser.WaitForExit(400))
        {
            browser.Refresh();
            if (browser.HasExited) return;
            if (browser.MainWindowHandle != IntPtr.Zero)
            {
                wasVisible = true;
                missing = 0;
            }
            else if (wasVisible && ++missing >= 5)
            {
                // Chromium may linger in background mode after its final window closes.
                // This process uses an exclusive user-data-dir created by this invocation.
                if (!browser.WaitForExit(3000))
                {
                    try { browser.Kill(); } catch (InvalidOperationException) { }
                    browser.WaitForExit();
                }
                return;
            }
        }
    }

    // Check the real launcher, bundled runtime and UI without loading a browser
    // profile, reading credentials, logging the URL or contacting a remote host.
    private static bool CheckAsset(string url, string marker)
    {
        HttpWebRequest request = (HttpWebRequest)WebRequest.Create(url);
        request.Proxy = null;
        request.AllowAutoRedirect = false;
        request.Timeout = 5000;
        request.ReadWriteTimeout = 5000;
        request.KeepAlive = false;
        using (HttpWebResponse response = (HttpWebResponse)request.GetResponse())
        using (StreamReader input = new StreamReader(response.GetResponseStream()))
        {
            return response.StatusCode == HttpStatusCode.OK && input.ReadToEnd().Contains(marker);
        }
    }

    [STAThread]
    private static int Main(string[] parameters)
    {
        bool selfTest = parameters.Length == 1 && parameters[0] == "--self-test";
        string root = AppDomain.CurrentDomain.BaseDirectory;
        Process node = null;
        string profile = null;
        bool readyReceived = false;
        try
        {
            ProcessStartInfo start = new ProcessStartInfo(Path.Combine(root, @"runtime\node.exe"),
                "\"" + Path.Combine(root, @"src\local-gui-server.mjs") + "\" --launcher");
            start.WorkingDirectory = root;
            start.CreateNoWindow = true;
            start.UseShellExecute = false;
            start.RedirectStandardInput = true;
            start.RedirectStandardOutput = true;
            start.RedirectStandardError = true;
            node = Process.Start(start);
            node.BeginErrorReadLine();
            string line = null;
            using (ManualResetEvent ready = new ManualResetEvent(false))
            {
                // Read only the startup handshake. Never write the URL or its token to a log.
                Thread reader = new Thread(delegate()
                {
                    try { line = node.StandardOutput.ReadLine(); }
                    catch (IOException) { }
                    catch (InvalidOperationException) { }
                    finally { try { ready.Set(); } catch (ObjectDisposedException) { } }
                });
                reader.IsBackground = true;
                reader.Start();
                if (!ready.WaitOne(20000)) throw new TimeoutException();
            }
            string url = ReadReady(line);
            readyReceived = true;
            if (selfTest)
            {
                string site = new Uri(url).GetLeftPart(UriPartial.Authority);
                return CheckAsset(url, "id=\"checkTarget\"") &&
                    CheckAsset(site + "/app.js", "showTargetPreview") &&
                    CheckAsset(site + "/style.css", ".record-preview") ? 0 : 2;
            }
            string browser = FindBrowser();
            if (browser != null)
            {
                profile = Path.Combine(Path.GetTempPath(), "InELNAssistant-" + Guid.NewGuid().ToString("N"));
                Directory.CreateDirectory(profile);
                string args = "--no-first-run --no-default-browser-check --disable-background-mode --disable-extensions " +
                    "--user-data-dir=\"" + profile + "\" --app=\"" + url + "\"";
                ProcessStartInfo app = new ProcessStartInfo(browser, args);
                app.UseShellExecute = false;
                using (Process window = Process.Start(app)) WaitForAppWindow(window);
            }
            else
            {
                Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
                MessageBox.Show("已用默认浏览器打开工作台。使用完毕后，点击确定以关闭本机服务。", "鹰谷实验记录助手");
            }
            return 0;
        }
        catch (Exception)
        {
            if (selfTest) return 1;
            MessageBox.Show("无法启动工作台。请解压完整便携包，并确认 runtime 下有 node.exe，当前目录可写。",
                "鹰谷实验记录助手", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
        finally
        {
            if (node != null)
            {
                try
                {
                    if (!node.HasExited)
                    {
                        // EOF allows Node to finish any in-flight draft verification and remove staging files.
                        try { node.StandardInput.Close(); } catch (IOException) { }
                        if (!node.WaitForExit(readyReceived ? 120000 : 2000))
                        {
                            node.Kill();
                            node.WaitForExit();
                        }
                    }
                }
                catch (InvalidOperationException) { }
                finally { node.Dispose(); }
            }
            CleanProfile(profile);
        }
    }
}
