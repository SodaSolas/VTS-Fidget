// 托盘图标。由 VTS-Fidget.exe 启动：点了什么就往标准输出写一行，标准输入关闭就退出。
// 用 Windows 自带的 csc 编译，只能用 C# 5 的写法。
using System;
using System.Drawing;
using System.Reflection;
using System.Text;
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
        menu.Items.Add("打开界面", null, delegate { Say("open"); });
        menu.Items.Add("退出", null, delegate { Say("quit"); });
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
