// 托盘图标。由 VTS-Fidget.exe 启动：点了什么就往标准输出写一行，标准输入关闭就退出。
// 用 Windows 自带的 csc 编译，只能用 C# 5 的写法。
using System;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

[assembly: AssemblyTitle("VTS-Fidget")]
[assembly: AssemblyProduct("VTS-Fidget")]
[assembly: AssemblyCompany("Saisaki")]
[assembly: AssemblyVersion("VERSION.0")]

static class Tray
{
    static void Say(string what)
    {
        try { Console.Out.WriteLine(what); Console.Out.Flush(); }
        catch (System.IO.IOException) { Application.Exit(); }
    }

    /// 语言跟着界面里选的走。还没有设置文件时看系统，规则和 lib/config.mjs 的 firstConfig 一样
    static string Pick(string zh, string en)
    {
        try
        {
            string config = File.ReadAllText(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "config.json"));
            return Regex.IsMatch(config, "\"lang\":\\s*\"en\"") ? en : zh;
        }
        catch (IOException) { return CultureInfo.CurrentCulture.Name.StartsWith("zh") ? zh : en; }
        catch (UnauthorizedAccessException) { return zh; }
    }

    [STAThread]
    static void Main(string[] args)
    {
        Application.EnableVisualStyles();
        if (args.Length == 2 && args[0] == "--message")
        {
            MessageBox.Show(args[1], "VTS-Fidget", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return;
        }
        var menu = new ContextMenuStrip();
        var open = menu.Items.Add("", null, delegate { Say("open"); });
        var quit = menu.Items.Add("", null, delegate { Say("quit"); });
        Action name = delegate { open.Text = Pick("打开界面", "Open"); quit.Text = Pick("退出", "Quit"); };
        name();
        menu.Opening += delegate { name(); }; // 每次打开都重新看，界面里刚换的语言马上生效
        var icon = new NotifyIcon
        {
            Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath), Text = "VTS-Fidget", ContextMenuStrip = menu, Visible = true,
        };
        icon.DoubleClick += delegate { Say("open"); };

        var context = SynchronizationContext.Current ?? new WindowsFormsSynchronizationContext();
        var watch = new Thread(delegate()
        {
            while (Console.In.ReadLine() != null) { }
            context.Post(delegate { Application.Exit(); }, null);
        });
        watch.IsBackground = true;
        watch.Start();
        Application.Run();
        icon.Visible = false;
        icon.Dispose();
    }
}
