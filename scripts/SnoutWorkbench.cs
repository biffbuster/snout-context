// Build with .NET Framework csc /target:winexe /r:System.Windows.Forms.dll /r:System.Drawing.dll
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Text;
using System.Windows.Forms;

sealed class SnoutWorkbench : Form {
    static readonly string Here = AppDomain.CurrentDomain.BaseDirectory;
    static readonly string Host = Path.Combine(Here, @"scripts\workbench-host.mjs");
    static readonly string Node = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"nodejs\node.exe");
    readonly ComboBox project = new ComboBox();
    readonly Button open = new Button(), browse = new Button(), stop = new Button();
    readonly Label status = new Label();
    Process server;
    string url;

    [STAThread] static int Main(string[] args) {
        if (args.Length == 2 && args[0] == "--check") {
            Process child = null;
            try {
                var address = Start(args[1], out child);
                using (var client = new WebClient()) {
                    client.Proxy = null;
                    string page = client.DownloadString(address + "/");
                    if (!page.Contains("snout-token") || !page.Contains("new-task")) return 3;
                }
                child.StandardInput.Close();
                return child.WaitForExit(5000) && child.ExitCode == 0 ? 0 : 4;
            } catch { return 2; }
            finally { if (child != null) child.Dispose(); }
        }
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Application.Run(new SnoutWorkbench());
        return 0;
    }

    static string Start(string folder, out Process child) {
        if (!File.Exists(Node)) throw new FileNotFoundException("Node.js was not found in Program Files.");
        if (!File.Exists(Host)) throw new FileNotFoundException("Keep the launcher with its scripts and dist folders.");
        if (!Directory.Exists(folder)) throw new DirectoryNotFoundException("Choose an existing project folder.");
        var config = new ProcessStartInfo(Node, "\"" + Host + "\"") {
            WorkingDirectory = Path.GetFullPath(folder), UseShellExecute = false,
            CreateNoWindow = true, RedirectStandardInput = true, RedirectStandardOutput = true
        };
        foreach (string key in new [] {"NODE_OPTIONS","NODE_PATH","SNOUT_DIR","CLAUDE_PROJECT_DIR"})
            config.EnvironmentVariables.Remove(key);
        child = Process.Start(config);
        try {
            var result = child.StandardOutput.ReadLineAsync();
            Uri uri;
            if (!result.Wait(15000) || !Uri.TryCreate(result.Result, UriKind.Absolute, out uri) ||
                uri.Scheme != "http" || uri.Host != "127.0.0.1" || uri.Port < 1 ||
                uri.UserInfo.Length != 0 || uri.PathAndQuery != "/" || uri.Fragment.Length != 0)
                throw new InvalidOperationException("The local Workbench did not start. Check the project and Node.js version.");
            return uri.GetLeftPart(UriPartial.Authority);
        } catch {
            child.StandardInput.Close();
            child.Dispose();
            throw;
        }
    }

    SnoutWorkbench() {
        Text = "Snout Workbench";
        Font = new Font("Segoe UI",10);
        AutoScaleMode = AutoScaleMode.Dpi;
        ClientSize = new Size(604,254);
        StartPosition = FormStartPosition.CenterScreen;
        FormBorderStyle = FormBorderStyle.FixedSingle;
        MaximizeBox = false;
        BackColor = Color.FromArgb(24,25,30);
        ForeColor = Color.White;
        var logo = Path.Combine(Here,"snout.png");
        if (File.Exists(logo)) {
            var mark = new PictureBox { Image = Image.FromFile(logo), SizeMode = PictureBoxSizeMode.Zoom };
            Place(mark,24,18,46,44);
        }
        Place(new Label { Text="Snout Workbench", Font=new Font("Segoe UI",16,FontStyle.Bold) },80,22,460,38);
        Place(new Label { Text="Project folder" },24,79,530,23);
        project.DropDownStyle = ComboBoxStyle.DropDownList;
        project.DropDownWidth = 650;
        var list = Path.Combine(Here,"projects.txt");
        if (File.Exists(list)) foreach (var folder in File.ReadAllLines(list,Encoding.UTF8))
            if (Path.IsPathRooted(folder) && Directory.Exists(folder)) project.Items.Add(Path.GetFullPath(folder));
        if (project.Items.Count > 0) project.SelectedIndex = 0;
        Place(project,24,104,434,32);
        ActionButton(browse,"Browse…",470,102,110,false);
        status.ForeColor = Color.FromArgb(191,194,207);
        Place(status,24,145,555,36);
        ActionButton(stop,"Stop",24,194,96,false);
        ActionButton(open,"Open Snout",399,194,181,true);
        browse.Click += delegate {
            using (var picker = new FolderBrowserDialog()) {
                picker.Description="Choose a project for Snout";
                picker.ShowNewFolderButton=false;
                if (picker.ShowDialog(this)==DialogResult.OK) {
                    if (!project.Items.Contains(picker.SelectedPath)) project.Items.Add(picker.SelectedPath);
                    project.SelectedItem=picker.SelectedPath;
                    RefreshState();
                }
            }
        };
        open.Click += delegate {
            try {
                if (server == null || server.HasExited) {
                    server=null;
                    Process child;
                    url=Start(project.Text,out child);
                    server=child;
                    RefreshState();
                }
                Process.Start(new ProcessStartInfo(url) { UseShellExecute=true });
            } catch (Exception e) { MessageBox.Show(this,e.Message,Text); }
        };
        stop.Click += delegate { StopServer(); };
        FormClosing += (sender,e) => { e.Cancel=!StopServer(); };
        AcceptButton=open;
        RefreshState();
    }

    void Place(Control c,int x,int y,int width,int height) {
        c.SetBounds(x,y,width,height);
        Controls.Add(c);
    }

    void ActionButton(Button b,string label,int x,int y,int width,bool accent) {
        b.Text=label;
        b.FlatStyle=FlatStyle.Flat;
        b.FlatAppearance.BorderSize=0;
        b.BackColor=accent ? Color.FromArgb(249,155,193) : Color.FromArgb(52,55,65);
        b.ForeColor=accent ? Color.FromArgb(36,24,31) : Color.White;
        b.Cursor=Cursors.Hand;
        Place(b,x,y,width,accent ? 38 : 32);
    }

    void RefreshState() {
        bool live=server!=null && !server.HasExited;
        project.Enabled=browse.Enabled=!live;
        stop.Visible=live;
        open.Enabled=project.SelectedIndex>=0;
        open.Text=live ? "Reopen Snout" : "Open Snout";
        status.Text=live ? "Running locally at " + url + ". Keep this window open while you work." :
            "Start a session or continue a handoff in your browser. Your project stays local.";
    }

    bool StopServer() {
        if (server!=null && !server.HasExited) {
            if (MessageBox.Show(this,"Stop this Workbench? Finish any running turns first.",Text,
                MessageBoxButtons.YesNo,MessageBoxIcon.Question,MessageBoxDefaultButton.Button2)!=DialogResult.Yes) return false;
            server.StandardInput.Close();
            server.WaitForExit(3000);
        }
        if (server!=null) server.Dispose();
        server=null;
        RefreshState();
        return true;
    }
}
