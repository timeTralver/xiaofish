param([switch]$SelfTest)

#Requires -Version 5.1
$ErrorActionPreference = 'Stop'

$script:AppDir = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
$script:LogFile = Join-Path $script:AppDir 'ui.log'
$script:SizeFile = Join-Path $script:AppDir 'window-size.json'

function Write-UiLog([string]$msg) {
    try {
        [System.IO.File]::AppendAllText($script:LogFile, (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + ' ' + $msg + "`r`n", [System.Text.Encoding]::UTF8)
    } catch { }
}

trap {
    $where = $_.InvocationInfo.ScriptLineNumber
    Write-UiLog ("ERROR line " + $where + ": " + $_.Exception.Message + " | " + $_.ScriptStackTrace)
    throw
}

Write-UiLog 'START'

# 单实例：已经有小窗在跑就让它自己跳到前面，不再开第二个
if (-not $SelfTest) {
    try {
        $script:Mutex = New-Object System.Threading.Mutex($false, 'Local\MediaRemoteUI')
        if (-not $script:Mutex.WaitOne(0)) {
            try {
                $flag = Join-Path $script:AppDir 'show.flag'
                [System.IO.File]::WriteAllText($flag, (Get-Date -Format 'HH:mm:ss'))
            } catch { }
            Write-UiLog 'EXIT already running'
            exit
        }
    } catch { }
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -Path (Join-Path $script:AppDir 'hotkeys.cs') -ReferencedAssemblies @('System.dll')
[RemoteKeys]::PreserveDisplayScale()
[System.Windows.Forms.Application]::EnableVisualStyles()
Write-UiLog 'ASSEMBLIES OK'

$ApiBase      = 'http://127.0.0.1:8787'
$BgColor      = [System.Drawing.Color]::FromArgb(52, 49, 68)
$BtnBg        = [System.Drawing.Color]::FromArgb(52, 49, 68)
$HoverBg      = [System.Drawing.Color]::FromArgb(90, 81, 111)
$PressBg      = [System.Drawing.Color]::FromArgb(110, 99, 137)
$ToggleBg     = [System.Drawing.Color]::FromArgb(52, 49, 68)
$ToggleHover  = [System.Drawing.Color]::FromArgb(90, 81, 111)
$TogglePress  = [System.Drawing.Color]::FromArgb(110, 99, 137)
$IconColor    = [System.Drawing.Color]::FromArgb(241, 243, 252)
$PinOn        = [System.Drawing.Color]::FromArgb(158, 186, 255)
$IdleAlpha    = 0.06

$script:Hover = @{}
$script:Bound = $null
$script:Pinned = $true
$script:StartupEnabled = $false
$script:IsPlaying = $true
$script:OptimisticUntil = [DateTime]::MinValue
# 刚启动/刚从托盘叫出来时先亮一会儿，否则窗口一出现就又淡没了，人会以为没启动成功
$script:HoldUntil = (Get-Date).AddMilliseconds(2500)
$script:Timer = $null
$script:Drag = $false
$script:DragStart = New-Object System.Drawing.Point(0, 0)

# 按下反馈：点一下立刻亮，170ms 后复原（切视频本来就没有状态变化，靠这个让点击有回应）
$script:Buttons = @{}
$script:FlashName = ''
$script:FlashUntil = [DateTime]::MinValue
$script:FlashTimer = New-Object System.Windows.Forms.Timer
$script:FlashTimer.Interval = 180
$script:FlashTimer.Add_Tick({
    $script:FlashTimer.Stop()
    $n = $script:FlashName
    $script:FlashName = ''
    $script:FlashUntil = [DateTime]::MinValue
    if ($n -ne '' -and $script:Buttons.ContainsKey($n)) { $script:Buttons[$n].Invalidate() }
})

function Invoke-Remote([string]$action) {
    try {
        $req = [System.Net.WebRequest]::Create("$ApiBase/action")
        $req.Method = 'POST'
        $req.Proxy = $null
        $req.Timeout = 1200
        $req.ServicePoint.Expect100Continue = $false
        $req.KeepAlive = $true
        $req.ContentType = 'application/json'
        $bytes = [System.Text.Encoding]::UTF8.GetBytes('{"action":"' + $action + '"}')
        $req.ContentLength = $bytes.Length
        $stream = $req.GetRequestStream()
        $stream.Write($bytes, 0, $bytes.Length)
        $stream.Close()
        $resp = $req.GetResponse()
        $resp.Close()
        return $true
    } catch {
        Write-UiLog ('action failed ' + $action + ': ' + $_.Exception.Message)
        return $false
    }
}

function Get-State {
    try {
        $req = [System.Net.WebRequest]::Create("$ApiBase/state")
        $req.Method = 'GET'
        $req.Proxy = $null
        $req.Timeout = 300
        $resp = $req.GetResponse()
        $reader = New-Object System.IO.StreamReader -ArgumentList @($resp.GetResponseStream())
        $text = $reader.ReadToEnd()
        $reader.Dispose()
        $resp.Close()
        if ($text -match '"playing":true') { return $true }
        if ($text -match '"playing":false') { return $false }
        return $null
    } catch {
        return $null
    }
}

function Invoke-Shutdown {
    try {
        $req = [System.Net.WebRequest]::Create("$ApiBase/shutdown")
        $req.Method = 'POST'
        $req.Proxy = $null
        $req.Timeout = 800
        $req.ContentLength = 0
        $resp = $req.GetResponse()
        $resp.Close()
    } catch { }
}

function Get-RoundRegion([int]$w, [int]$h, [int]$r) {
    $p = New-Object System.Drawing.Drawing2D.GraphicsPath
    $p.AddArc(0, 0, $r, $r, 180, 90)
    $p.AddArc($w - $r, 0, $r, $r, 270, 90)
    $p.AddArc($w - $r, $h - $r, $r, $r, 0, 90)
    $p.AddArc(0, $h - $r, $r, $r, 90, 90)
    $p.CloseFigure()
    return New-Object System.Drawing.Region($p)
}

function Get-RoundPath([int]$w, [int]$h, [int]$r) {
    $p = New-Object System.Drawing.Drawing2D.GraphicsPath
    $p.AddArc(0, 0, $r, $r, 180, 90)
    $p.AddArc($w - $r, 0, $r, $r, 270, 90)
    $p.AddArc($w - $r, $h - $r, $r, $r, 0, 90)
    $p.AddArc(0, $h - $r, $r, $r, 90, 90)
    $p.CloseFigure()
    return $p
}

# kind: prev / next / play(暂停态,点击播放) / pause(播放态,点击暂停) / pin / min / close
function Draw-Icon($g, [string]$kind, [int]$w, [int]$h, $color) {
    $iconState = $null
    if ($kind -in 'pin','min','close') {
        # 小图标以 12×12 为基准绘制，随按钮实际像素缩放，保持居中。
        $iconState = $g.Save()
        $g.ScaleTransform([single]($w / 12.0), [single]($h / 12.0))
    }
    $f = [Math]::Min($w, $h) / 40.0
    if ($kind -in 'pin','min','close') { $f = 1.0 }
    $penW = [double](2 * $f)
    if ($penW -lt 1.2) { $penW = 1.2 }
    $pen = New-Object System.Drawing.Pen -ArgumentList @($color, [float]$penW)
    $pen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
    $pen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
    $brush = New-Object System.Drawing.SolidBrush -ArgumentList @($color)
    $cx = [int]($w / 2)
    $cy = [int]($h / 2)

    switch ($kind) {
        'prev' {
            $a = [int]($cy - 8 * $f)
            $b = [int]($cy + 8 * $f)
            $x1 = [int]($cx - 17 * $f)
            $x2 = [int]($cx - 1 * $f)
            $x3 = [int]($cx - 15 * $f)
            $g.DrawLine($pen, $x1, $a, $x1, $b)
            $pts = New-Object 'System.Drawing.Point[]' 3
            $pts[0] = New-Object System.Drawing.Point -ArgumentList @($x2, $a)
            $pts[1] = New-Object System.Drawing.Point -ArgumentList @($x3, $cy)
            $pts[2] = New-Object System.Drawing.Point -ArgumentList @($x2, $b)
            $g.FillPolygon($brush, $pts)
        }
        'next' {
            $a = [int]($cy - 8 * $f)
            $b = [int]($cy + 8 * $f)
            $x1 = [int]($cx + 1 * $f)
            $x2 = [int]($cx + 15 * $f)
            $x3 = [int]($cx + 17 * $f)
            $pts = New-Object 'System.Drawing.Point[]' 3
            $pts[0] = New-Object System.Drawing.Point -ArgumentList @($x1, $a)
            $pts[1] = New-Object System.Drawing.Point -ArgumentList @($x2, $cy)
            $pts[2] = New-Object System.Drawing.Point -ArgumentList @($x1, $b)
            $g.FillPolygon($brush, $pts)
            $g.DrawLine($pen, $x3, $a, $x3, $b)
        }
        'pause' {
            $a = [int]($cy - 9 * $f)
            $b = [int]($cy + 9 * $f)
            $barPen = New-Object System.Drawing.Pen -ArgumentList @($color, [float](5 * $f))
            $barPen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
            $barPen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
            $xa = [int]($cx - 5.5 * $f)
            $xb = [int]($cx + 5.5 * $f)
            $g.DrawLine($barPen, $xa, $a, $xa, $b)
            $g.DrawLine($barPen, $xb, $a, $xb, $b)
            $barPen.Dispose()
        }
        'play' {
            $a = [int]($cy - 10 * $f)
            $b = [int]($cy + 10 * $f)
            $pts = New-Object 'System.Drawing.Point[]' 3
            $pts[0] = New-Object System.Drawing.Point -ArgumentList @([int]($cx - 7 * $f), $a)
            $pts[1] = New-Object System.Drawing.Point -ArgumentList @([int]($cx + 9 * $f), $cy)
            $pts[2] = New-Object System.Drawing.Point -ArgumentList @([int]($cx - 7 * $f), $b)
            $g.FillPolygon($brush, $pts)
        }
        'pin' {
            $pen.Width = 1.15
            $g.DrawLine($pen, 3, 9, 5, 7)
            $g.DrawLine($pen, 3, 6, 6, 9)
            $g.DrawLine($pen, 3, 6, 5, 5)
            $g.DrawLine($pen, 5, 5, 6, 2)
            $g.DrawLine($pen, 6, 2, 10, 6)
            $g.DrawLine($pen, 10, 6, 7, 7)
            $g.DrawLine($pen, 7, 7, 6, 9)
        }
        'min' {
            $g.DrawLine($pen, 3, 6, 9, 6)
        }
        'close' {
            $g.DrawLine($pen, 3, 3, 9, 9)
            $g.DrawLine($pen, 9, 3, 3, 9)
        }
    }
    $pen.Dispose()
    $brush.Dispose()
    if ($null -ne $iconState) { $g.Restore($iconState) }
}

function Test-Server {
    try {
        $req = [System.Net.WebRequest]::Create("$ApiBase/health")
        $req.Proxy = $null
        $req.Timeout = 500
        $resp = $req.GetResponse()
        $resp.Close()
        return $true
    } catch { return $false }
}

# 兜底：如果批处理那边的 launcher 没把服务拉起来，这里补一次
# 用 CreateNoWindow，绝不产生控制台窗口，Alt+Tab 里也不会多出一项
function Start-Server {
    if (Test-Server) { return }
    try {
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $localNode = Join-Path $script:AppDir 'node.exe'
        if (Test-Path -LiteralPath $localNode) {
            $psi.FileName = $localNode
        } else {
            # 仓库不打包 Node，其他用户可以使用 PATH 中安装的版本。
            $node = Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1
            $psi.FileName = $node.Source
        }
        $psi.Arguments = 'server.js'
        $psi.WorkingDirectory = $script:AppDir
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow = $true
        [System.Diagnostics.Process]::Start($psi) | Out-Null
        Write-UiLog 'SERVER SPAWNED'
    } catch {
        Write-UiLog ('SERVER START error ' + $_.Exception.Message)
    }
}

function Move-FormByDrag {
    if (-not $script:Drag) { return }
    $pos = [System.Windows.Forms.Cursor]::Position
    $script:Form.Left = $script:Form.Left + ($pos.X - $script:DragStart.X)
    $script:Form.Top = $script:Form.Top + ($pos.Y - $script:DragStart.Y)
    $script:DragStart = $pos
}

# 托盘图标：深色圆底 + 两条白色竖条
function New-TrayIcon {
    $bmp = New-Object System.Drawing.Bitmap -ArgumentList @(32, 32)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.Clear([System.Drawing.Color]::Transparent)
    $bg = New-Object System.Drawing.SolidBrush -ArgumentList @([System.Drawing.Color]::FromArgb(255, 44, 46, 52))
    $g.FillEllipse($bg, 1, 1, 30, 30)
    $bg.Dispose()
    $fg = New-Object System.Drawing.SolidBrush -ArgumentList @([System.Drawing.Color]::FromArgb(255, 236, 238, 242))
    $g.FillRectangle($fg, 10, 9, 4, 14)
    $g.FillRectangle($fg, 18, 9, 4, 14)
    $fg.Dispose()
    $g.Dispose()
    $script:TrayBmp = $bmp
    $script:TrayHicon = $bmp.GetHicon()
    $tmp = [System.Drawing.Icon]::FromHandle($script:TrayHicon)
    return (New-Object System.Drawing.Icon -ArgumentList @($tmp, 16, 16))
}

function Show-Widget {
    try {
        $form.Show()
        if ($form.WindowState -ne [System.Windows.Forms.FormWindowState]::Normal) {
            $form.WindowState = [System.Windows.Forms.FormWindowState]::Normal
        }
        # 默认置顶：每次显示都强制置顶，只有手动取消图钉时才交给 UnpinTimer 取消
        $form.TopMost = $true
        # 从托盘叫出来时先亮 2.5 秒，不然鼠标还没移过去就又淡没了
        $script:HoldUntil = (Get-Date).AddMilliseconds(2500)
        $form.Opacity = 1.0
        $form.Activate()
        $form.BringToFront()
        if (-not $script:Pinned -and $script:UnpinTimer -ne $null) { $script:UnpinTimer.Start() }
        if ($script:Tray -ne $null) { $script:Tray.Text = 'MediaRemote' }
    } catch { }
}

function Hide-Widget {
    # 托盘图标不在就绝不收窗口，否则窗口一收就再也找不回来了
    if ($script:Tray -eq $null) { Write-UiLog 'HIDE skipped: no tray icon'; return }
    try {
        $form.Hide()
    } catch {
        Write-UiLog ('HIDE error ' + $_.Exception.Message)
    }
}

function Get-StartupInfo([string]$folder) {
    $linkPath = Join-Path $folder '小 Fish.lnk'
    $info = @{ Path = $linkPath; Owned = $false; Enabled = $false; Exists = (Test-Path -LiteralPath $linkPath) }
    if (-not $info.Exists) { return $info }
    $shell = New-Object -ComObject WScript.Shell
    $link = $shell.CreateShortcut($linkPath)
    $info.Owned = ($link.Description -eq '小 Fish 开机自启动')
    $expected = '"' + (Join-Path $script:AppDir '启动.vbs') + '"'
    $info.Enabled = $info.Owned -and ($link.TargetPath -ieq (Join-Path $env:SystemRoot 'System32\wscript.exe')) -and ($link.Arguments -eq $expected)
    return $info
}

function Set-StartupEnabled([bool]$enabled, [string]$folder) {
    $info = Get-StartupInfo $folder
    # 不覆盖或删除同名的其他快捷方式。
    if ($info.Exists -and -not $info.Owned) { throw '启动文件夹中已有同名快捷方式，请先检查。' }
    if ($enabled) {
        $shell = New-Object -ComObject WScript.Shell
        $link = $shell.CreateShortcut($info.Path)
        $link.TargetPath = Join-Path $env:SystemRoot 'System32\wscript.exe'
        $link.Arguments = '"' + (Join-Path $script:AppDir '启动.vbs') + '"'
        $link.WorkingDirectory = $script:AppDir
        $link.Description = '小 Fish 开机自启动'
        $link.Save()
    } elseif ($info.Exists) {
        Remove-Item -LiteralPath $info.Path -Force -ErrorAction Stop
    }
}

function New-KeyButton([int]$x, [int]$y, [int]$w, [int]$h, [string]$kind) {
    $p = New-Object System.Windows.Forms.Panel
    $p.Name = $kind
    $px = [int]$x
    $py = [int]$y
    $p.Location = New-Object System.Drawing.Point -ArgumentList @($px, $py)
    $p.Size = New-Object System.Drawing.Size($w, $h)
    $p.BackColor = [System.Drawing.Color]::Transparent
    $p.Cursor = [System.Windows.Forms.Cursors]::Hand
    $script:Hover[$kind] = $false
    $script:Buttons[$kind] = $p

    $p.Add_Paint({
        param($s, $e)
        $e.Graphics.SmoothingMode = 'AntiAlias'
        $isToggle = ($s.Name -eq 'toggle')
        $bg = $BgColor
        if ($s.Name -eq 'pin' -or $s.Name -eq 'min' -or $s.Name -eq 'close') { $bg = $BtnBg }
        if ($isToggle) { $bg = $ToggleBg }
        if ($script:Hover[$s.Name]) {
            $bg = $HoverBg
            if ($isToggle) { $bg = $ToggleHover }
        }
        if ($script:FlashName -eq $s.Name -and (Get-Date) -lt $script:FlashUntil) {
            $bg = $PressBg
            if ($isToggle) { $bg = $TogglePress }
        }
        if ($s.Name -eq 'pin' -and $script:Bound -ne $null -and $script:Bound.TopMost) { $bg = $ToggleBg }
        $r = 14
        if ($s.Width -le 18) { $r = 7 }
        if ($script:Hover[$s.Name] -or $script:FlashName -eq $s.Name) {
            $path = Get-RoundPath $s.Width $s.Height $r
            $bBrush = New-Object System.Drawing.SolidBrush -ArgumentList @($bg)
            $e.Graphics.FillPath($bBrush, $path)
            $bBrush.Dispose()
            $path.Dispose()
        }

        $c = $IconColor
        if ($s.Name -eq 'pin' -and $script:Bound -ne $null -and $script:Bound.TopMost) { $c = $PinOn }
        if ($s.Name -eq 'startup') {
            if ($script:StartupEnabled) { $c = $PinOn }
            $font = New-Object System.Drawing.Font('Microsoft YaHei UI', [single]([Math]::Max(8.5, $s.Height * 0.65)), [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
            $brush = New-Object System.Drawing.SolidBrush($c)
            $format = New-Object System.Drawing.StringFormat
            $format.Alignment = [System.Drawing.StringAlignment]::Center
            $format.LineAlignment = [System.Drawing.StringAlignment]::Center
            $e.Graphics.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
            $e.Graphics.DrawString('启', $font, $brush, (New-Object System.Drawing.RectangleF(0, 0, $s.Width, $s.Height)), $format)
            $font.Dispose(); $brush.Dispose(); $format.Dispose()
            return
        }
        $ikind = $s.Name
        if ($s.Name -eq 'toggle') {
            if ($script:IsPlaying) { $ikind = 'pause' } else { $ikind = 'play' }
        }
        Draw-Icon $e.Graphics $ikind $s.Width $s.Height $c
    })
    $p.Add_MouseEnter({ param($s, $e) $script:Hover[$s.Name] = $true; $s.Invalidate() })
    $p.Add_MouseLeave({ param($s, $e) $script:Hover[$s.Name] = $false; $s.Invalidate() })
    $p.Add_MouseDown({
        param($s, $e)
        if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
            $script:Drag = $true
            $script:DragStart = [System.Windows.Forms.Cursor]::Position
        }
    })
    $p.Add_MouseMove({ param($s, $e) Move-FormByDrag })
    $p.Add_MouseUp({
        param($s, $e)
        $script:Drag = $false
        if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
            $script:FlashName = $s.Name
            $script:FlashUntil = (Get-Date).AddMilliseconds(170)
            $s.Invalidate()
            if ($script:FlashTimer -ne $null) { $script:FlashTimer.Stop(); $script:FlashTimer.Start() }
        } else {
            $s.Invalidate()
        }
    })
    return $p
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

# 自定义窗体类：创建时就带 WS_EX_TOOLWINDOW（Alt+Tab 不显示），窗口重建也会保持
try {
    $script:ToolForm = Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Windows.Forms;
public class ToolForm : Form {
    [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
    [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);

    protected override CreateParams CreateParams {
        get {
            CreateParams cp = base.CreateParams;
            cp.ExStyle |= 0x80;     // WS_EX_TOOLWINDOW
            cp.ExStyle &= ~0x40000; // WS_EX_APPWINDOW
            return cp;
        }
    }
}
'@ -ReferencedAssemblies System.Windows.Forms.dll -PassThru
    $form = New-Object ToolForm
    Write-UiLog 'TOOLFORM OK'
} catch {
    Write-UiLog ('TOOLFORM fail: ' + $_.Exception.Message)
    $form = New-Object System.Windows.Forms.Form
}
if ($form -eq $null) { $form = New-Object System.Windows.Forms.Form }
$form.Text = 'MediaRemote'
$form.AutoScaleMode = [System.Windows.Forms.AutoScaleMode]::None
$form.FormBorderStyle = 'None'
$form.StartPosition = 'Manual'
$form.Size = New-Object System.Drawing.Size(360, 54)
$form.BackColor = $BgColor
$form.Opacity = 1.0
$form.TopMost = $true
$form.ShowInTaskbar = $false
$script:Form = $form
$script:Bound = $form

$hotkeyLabel = New-Object System.Windows.Forms.Label
$hotkeyLabel.Location = New-Object System.Drawing.Point(35, 20)
$hotkeyLabel.AutoSize = $true
$hotkeyLabel.BackColor = [System.Drawing.Color]::Transparent
$hotkeyLabel.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 8.5)
$hotkeyLabel.ForeColor = [System.Drawing.Color]::FromArgb(220, 218, 231)
$hotkeyLabel.Text = '快捷键关闭'
$form.Controls.Add($hotkeyLabel)

# 空闲时窗口几乎全透明。它又是置顶的，如果还吃鼠标点击，就会莫名其妙挡住下面的程序。
# 所以空闲时打开 WS_EX_TRANSPARENT（点击穿透），鼠标靠下面的坐标轮询发现进入后再关掉。
# 轮询不看窗口是否接收鼠标，所以穿透状态下依然能感知"鼠标移上来了"。
$script:ClickThrough = $false
# 直接复用 ToolForm 里已经编译好的 GetWindowLong/SetWindowLong，不再另外 Add-Type
$script:ExNative = $null
try { if ($form.GetType().Name -eq 'ToolForm') { $script:ExNative = [ToolForm] } } catch { }

function Set-ClickThrough([bool]$on) {
    $t = $script:ExNative
    if ($t -eq $null) { return }
    try {
        if ($form -eq $null -or $form.IsDisposed -or -not $form.IsHandleCreated) { return }
        $GWL_EXSTYLE = -20
        $WS_EX_TRANSPARENT = 0x20
        $cur = $t::GetWindowLong($form.Handle, $GWL_EXSTYLE)
        $isOn = (($cur -band $WS_EX_TRANSPARENT) -ne 0)
        if ($isOn -eq $on) { return }
        if ($on) { $new = $cur -bor $WS_EX_TRANSPARENT }
        else { $new = $cur -band (-bnot $WS_EX_TRANSPARENT) }
        [void]$t::SetWindowLong($form.Handle, $GWL_EXSTYLE, $new)
        $script:ClickThrough = $on
    } catch { }
}

$form.Add_MouseDown({
    param($s, $e)
    if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
        if ($e.X -ge $form.ClientSize.Width - 18 * $script:DisplayScale -and $e.Y -ge $form.ClientSize.Height - 18 * $script:DisplayScale) {
            $script:Resizing = $true
            $script:ResizeStart = [System.Windows.Forms.Cursor]::Position
            $script:ResizeStartWidth = $form.Width
            $form.Capture = $true
            return
        }
        $script:Drag = $true
        $script:DragStart = [System.Windows.Forms.Cursor]::Position
    }
})
$form.Add_MouseMove({
    param($s, $e)
    if ($script:Resizing) {
        $delta = [System.Windows.Forms.Cursor]::Position.X - $script:ResizeStart.X
        $width = [Math]::Max($script:BaseWidth * 0.75, [Math]::Min($script:BaseWidth * 2.0, $script:ResizeStartWidth + $delta))
        $form.Size = New-Object System.Drawing.Size([int]$width, [int]($width * $script:BaseHeight / $script:BaseWidth))
        return
    }
    $form.Cursor = if ($e.X -ge $form.ClientSize.Width - 18 * $script:DisplayScale -and $e.Y -ge $form.ClientSize.Height - 18 * $script:DisplayScale) { [System.Windows.Forms.Cursors]::SizeNWSE } else { [System.Windows.Forms.Cursors]::Default }
    Move-FormByDrag
})
$form.Add_MouseUp({
    param($s, $e)
    if ($script:Resizing) {
        try {
            $scale = $form.Width / [double]$script:BaseWidth
            $json = @{ scale = $scale } | ConvertTo-Json -Compress
            [System.IO.File]::WriteAllText($script:SizeFile, $json, [System.Text.Encoding]::UTF8)
        } catch { Write-UiLog ('SIZE SAVE ERROR ' + $_.Exception.Message) }
    }
    $script:Drag = $false; $script:Resizing = $false; $form.Capture = $false
})

$form.Add_Load({
    try {
        [RemoteKeys]::Start()
        $script:KeyTimer = New-Object System.Windows.Forms.Timer
        $script:KeyTimer.Interval = 50
        $script:KeyTimer.Add_Tick({
            $action = [RemoteKeys]::Next()
            switch ($action) {
                1 { Invoke-Remote 'prev' | Out-Null }
                2 {
                    $script:IsPlaying = -not $script:IsPlaying
                    $script:OptimisticUntil = (Get-Date).AddMilliseconds(700)
                    $btnToggle.Invalidate()
                    Invoke-Remote 'toggle' | Out-Null
                }
                3 { Invoke-Remote 'next' | Out-Null }
                4 {
                    $hotkeyLabel.Text = if ([RemoteKeys]::Enabled) { '快捷键开启' } else { '快捷键关闭' }
                    $hotkeyLabel.ForeColor = if ([RemoteKeys]::Enabled) { $PinOn } else { [System.Drawing.Color]::FromArgb(220, 218, 231) }
                    $script:HoldUntil = (Get-Date).AddSeconds(2)
                }
            }
        })
        $script:KeyTimer.Start()
    } catch {
        Write-UiLog ('HOTKEY ERROR ' + $_.Exception.Message)
        $hotkeyLabel.Text = '快捷键不可用'
    }
    Start-Server
    Update-WidgetLayout
    $wa = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
    $fx = [int]($wa.Right - $form.Width - 20 * $script:DisplayScale)
    $fy = [int]($wa.Bottom - $form.Height - 20 * $script:DisplayScale)
    $form.Location = New-Object System.Drawing.Point -ArgumentList @($fx, $fy)

    # 兜底确认工具窗口标志，并记录实际扩展样式便于排查
    try {
        $ex = [ToolForm]::GetWindowLong($form.Handle, -20)
        [void][ToolForm]::SetWindowLong($form.Handle, -20, ($ex -bor 0x80) -band (-bnot 0x40000))
        $ex2 = [ToolForm]::GetWindowLong($form.Handle, -20)
        Write-UiLog ('EXSTYLE 0x{0:X}' -f $ex2)
    } catch {
        Write-UiLog ('EXSTYLE fail: ' + $_.Exception.Message)
    }

    # 再次双击启动入口时，把已有的窗口拉到前面
    $script:ShowFlag = Join-Path $script:AppDir 'show.flag'
    $script:FlagTimer = New-Object System.Windows.Forms.Timer
    $script:FlagTimer.Interval = 500
    $script:FlagTimer.Add_Tick({
        if (-not (Test-Path -LiteralPath $script:ShowFlag)) { return }
        try { Remove-Item -LiteralPath $script:ShowFlag -Force -ErrorAction SilentlyContinue } catch { }
        Show-Widget
    })
    $script:FlagTimer.Start()

    $script:UnpinTimer = New-Object System.Windows.Forms.Timer
    $script:UnpinTimer.Interval = 700
    $script:UnpinTimer.Add_Tick({
        $script:UnpinTimer.Stop()
        if (-not $script:Pinned) { $form.TopMost = $false }
    })

    $script:Timer = New-Object System.Windows.Forms.Timer
    $script:Timer.Interval = 80
    $script:Timer.Add_Tick({
        # 鼠标进来就“出现”（完全不透明），移开就“隐藏”（几乎看不见，只剩一点影子，
        # 这样还能被鼠标找到并重新悬停——真的把窗口 Hide() 掉就再也悬停不到了）。
        $pos = [System.Windows.Forms.Cursor]::Position
        $inside = $form.Bounds.Contains($pos)
        if ($script:Resizing -or (-not $inside -and (Get-Date) -lt $script:HoldUntil)) { $inside = $true }
        # 鼠标进来立刻恢复可点，离开则让点击穿过去（否则透明窗口会挡住下面的程序）
        Set-ClickThrough (-not $inside)
        $target = if ($inside) { 1.0 } else { $IdleAlpha }
        $cur = $form.Opacity
        if ([Math]::Abs($cur - $target) -lt 0.02) {
            if ($cur -ne $target) { $form.Opacity = $target }
        } elseif ($cur -lt $target) {
            $form.Opacity = [Math]::Min($target, $cur + 0.28)
        } else {
            $form.Opacity = [Math]::Max($target, $cur - 0.10)
        }
    })
    $script:Timer.Start()

    # 轮询播放状态，切换中间按钮的播放/暂停图标
    $script:StateTimer = New-Object System.Windows.Forms.Timer
    $script:StateTimer.Interval = 250
    $script:StateTimer.Add_Tick({
        # 刚点完按钮的一小段窗口期内以本地判定为准，避免图标被旧状态顶回去
        if ((Get-Date) -lt $script:OptimisticUntil) { return }
        $st = Get-State
        if ($st -eq $null) {
            # 服务不在了，自动拉起（限频：10 秒最多试一次）
            if ($script:LastRescue -eq $null -or ((Get-Date) - $script:LastRescue).TotalSeconds -gt 10) {
                $script:LastRescue = Get-Date
                Start-Server
            }
            return
        }
        if ($st -ne $script:IsPlaying) {
            $script:IsPlaying = $st
            $btnToggle.Invalidate()
        }
    })
    $script:StateTimer.Start()
})

$form.Add_Shown({ Write-UiLog 'SHOWN' })

# 托盘图标：不占任务栏，只住在右下角通知区
$script:Tray = $null
if (-not $SelfTest) {
    try {
        $script:Tray = New-Object System.Windows.Forms.NotifyIcon
        $script:Tray.Icon = New-TrayIcon
        $script:Tray.Text = 'MediaRemote'
        $script:Tray.Visible = $true
        $script:Tray.Add_MouseClick({
            param($s, $e)
            if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
                Show-Widget
            }
        })
        $menu = New-Object System.Windows.Forms.ContextMenuStrip
        $miShow = $menu.Items.Add('显示窗口')
        $script:StartupMenu = $menu.Items.Add('开机自启动')
        $script:StartupMenu.Add_Click({ Toggle-Startup })
        $miExit = $menu.Items.Add('退出')
        $miShow.Add_Click({ Show-Widget })
        $miExit.Add_Click({
            Invoke-Shutdown
            if ($script:Timer -ne $null) { $script:Timer.Stop() }
            if ($script:StateTimer -ne $null) { $script:StateTimer.Stop() }
            if ($script:Tray -ne $null) { $script:Tray.Visible = $false; $script:Tray.Dispose(); $script:Tray = $null }
            $form.Close()
        })
        $script:Tray.ContextMenuStrip = $menu
        Write-UiLog 'TRAY OK'
    } catch {
        Write-UiLog ('TRAY ERROR ' + $_.Exception.Message)
    }
}

$btnPrev = New-KeyButton 120 11 35 32 'prev'
$btnToggle = New-KeyButton 159 9 38 36 'toggle'
$btnNext = New-KeyButton 201 11 35 32 'next'
$btnStartup = New-KeyButton 249 14 24 24 'startup'
$btnPin = New-KeyButton 281 18 16 16 'pin'
$btnMin = New-KeyButton 306 18 16 16 'min'
$btnClose = New-KeyButton 331 18 16 16 'close'
$script:StartupFolder = [Environment]::GetFolderPath('Startup')
$script:StartupTip = New-Object System.Windows.Forms.ToolTip
function Refresh-StartupDisplay {
    $script:StartupEnabled = (Get-StartupInfo $script:StartupFolder).Enabled
    $label = if ($script:StartupEnabled) { '开机自启动：已开启（点击关闭）' } else { '开机自启动：已关闭（点击开启）' }
    $script:StartupTip.SetToolTip($btnStartup, $label)
    if ($null -ne $script:StartupMenu) { $script:StartupMenu.Checked = $script:StartupEnabled }
    $btnStartup.Invalidate()
}
function Toggle-Startup {
    try {
        Refresh-StartupDisplay
        Set-StartupEnabled (-not $script:StartupEnabled) $script:StartupFolder
        Refresh-StartupDisplay
    } catch {
        Write-UiLog ('STARTUP ERROR ' + $_.Exception.Message)
        [void][System.Windows.Forms.MessageBox]::Show('无法修改开机自启动：' + $_.Exception.Message, '小 Fish', 'OK', 'Warning')
    }
}
try { Refresh-StartupDisplay } catch { Write-UiLog ('STARTUP READ ERROR ' + $_.Exception.Message) }
$btnStartup.Add_Click({ Toggle-Startup })

$btnPrev.Add_Click({ Invoke-Remote 'prev' | Out-Null })
$btnToggle.Add_Click({
    $script:IsPlaying = -not $script:IsPlaying
    $script:OptimisticUntil = (Get-Date).AddMilliseconds(700)
    $btnToggle.Invalidate()
    $btnToggle.Refresh()   # 先立即重绘图标，再去发请求
    Invoke-Remote 'toggle' | Out-Null
})
$btnNext.Add_Click({ Invoke-Remote 'next' | Out-Null })
$btnPin.Add_Click({
    $form.TopMost = -not $form.TopMost
    $script:Pinned = $form.TopMost
    $btnPin.Invalidate()
})
$btnMin.Add_Click({ Hide-Widget })
$btnClose.Add_Click({
    Invoke-Shutdown
    if ($script:Timer -ne $null) { $script:Timer.Stop() }
    if ($script:StateTimer -ne $null) { $script:StateTimer.Stop() }
    if ($script:Tray -ne $null) { $script:Tray.Visible = $false; $script:Tray.Dispose(); $script:Tray = $null }
    $form.Close()
})

$form.Controls.AddRange(@($btnPrev, $btnToggle, $btnNext, $btnStartup, $btnPin, $btnMin, $btnClose))
# 根据系统缩放调整布局，由应用直接以实际像素绘制，避免系统拉伸导致文字和图标模糊。
$screenGraphics = [System.Drawing.Graphics]::FromHwnd([IntPtr]::Zero)
$script:DisplayScale = $screenGraphics.DpiX / 96.0
$screenGraphics.Dispose()
if ([Math]::Abs($script:DisplayScale - 1.0) -gt 0.01) {
    $form.Scale((New-Object System.Drawing.SizeF([single]$script:DisplayScale, [single]$script:DisplayScale)))
}
$script:BaseWidth = $form.Width
$script:BaseHeight = $form.Height
$script:BaseFontSize = $hotkeyLabel.Font.Size
$script:WidgetFonts = @{}
$script:BaseBounds = @{}
foreach ($control in @($btnPrev, $btnToggle, $btnNext, $btnStartup, $btnPin, $btnMin, $btnClose, $hotkeyLabel)) {
    $script:BaseBounds[$control] = $control.Bounds
}
function Update-WidgetLayout {
    if ($form.ClientSize.Width -lt 20 -or $form.ClientSize.Height -lt 20) { return }
    $factor = $form.Width / [double]$script:BaseWidth
    foreach ($control in @($btnPrev, $btnToggle, $btnNext, $btnStartup, $btnPin, $btnMin, $btnClose, $hotkeyLabel)) {
        $rect = $script:BaseBounds[$control]
        $control.SetBounds([int]($rect.X * $factor), [int]($rect.Y * $factor), [int]($rect.Width * $factor), [int]($rect.Height * $factor))
    }
    # 复用不同缩放比例的字体，避免拖动时反复创建 GDI 字体。
    $fontKey = [int][Math]::Round($factor * 100)
    if (-not $script:WidgetFonts.ContainsKey($fontKey)) {
        $script:WidgetFonts[$fontKey] = New-Object System.Drawing.Font('Microsoft YaHei UI', [single]($script:BaseFontSize * $fontKey / 100.0))
    }
    $hotkeyLabel.Font = $script:WidgetFonts[$fontKey]
    $oldRegion = $form.Region
    $form.Region = Get-RoundRegion $form.ClientSize.Width $form.ClientSize.Height ([int]($form.ClientSize.Height * 0.48))
    if ($null -ne $oldRegion) { $oldRegion.Dispose() }
    $form.Invalidate($true)
}
$form.Add_Resize({ if ($script:BaseWidth -gt 0) { Update-WidgetLayout } })
try {
    if (Test-Path -LiteralPath $script:SizeFile) {
        $saved = Get-Content -LiteralPath $script:SizeFile -Raw -Encoding UTF8 | ConvertFrom-Json
        $savedScale = [double]$saved.scale
        # 限制在拖动允许的范围，防止损坏的配置导致窗口不可见。
        if (-not [double]::IsNaN($savedScale) -and $savedScale -ge 0.75 -and $savedScale -le 2.0) {
            $form.Size = New-Object System.Drawing.Size([int]($script:BaseWidth * $savedScale), [int]($script:BaseHeight * $savedScale))
        }
    }
} catch { Write-UiLog ('SIZE LOAD ERROR ' + $_.Exception.Message) }
$form.Add_Paint({
    param($s, $e)
    if ($s.ClientSize.Width -lt 2 -or $s.ClientSize.Height -lt 2) { return }
    $g = $e.Graphics
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $rect = New-Object System.Drawing.Rectangle(0, 0, $s.ClientSize.Width, $s.ClientSize.Height)
    $gradient = New-Object System.Drawing.Drawing2D.LinearGradientBrush($rect, [System.Drawing.Color]::FromArgb(91, 85, 110), [System.Drawing.Color]::FromArgb(34, 34, 45), 90.0)
    $g.FillRectangle($gradient, $rect)
    $gradient.Dispose()
    # 叠加柔和的紫色高光，模拟参考稿中的烟灰玻璃，不影响窗口整体透明度。
    foreach ($spot in @(@(0.00, -0.95, 0.42, 2.0, 80, 158, 142, 184), @(0.56, -1.10, 0.45, 2.0, 65, 152, 129, 177), @(0.72, 0.05, 0.40, 1.6, 50, 135, 109, 159))) {
        $ellipse = New-Object System.Drawing.Drawing2D.GraphicsPath
        $ellipse.AddEllipse([single]($s.Width * $spot[0]), [single]($s.Height * $spot[1]), [single]($s.Width * $spot[2]), [single]($s.Height * $spot[3]))
        $glow = New-Object System.Drawing.Drawing2D.PathGradientBrush($ellipse)
        $glow.CenterColor = [System.Drawing.Color]::FromArgb($spot[4], $spot[5], $spot[6], $spot[7])
        $glow.SurroundColors = [System.Drawing.Color[]]@([System.Drawing.Color]::FromArgb(0, $spot[5], $spot[6], $spot[7]))
        $g.FillPath($glow, $ellipse)
        $glow.Dispose(); $ellipse.Dispose()
    }
    $scale = $s.Width / [double]$script:BaseWidth * $script:DisplayScale
    $pen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(185, 140, 238), [single](3 * $scale))
    $pen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
    $pen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
    $g.DrawLine($pen, [single](11 * $scale), [single](17 * $scale), [single](11 * $scale), [single](37 * $scale))
    $pen.Dispose()
    $divider = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(85, 224, 218, 236), [single][Math]::Max(1, $scale * 0.6))
    $g.DrawLine($divider, [single](18 * $scale), [single](16 * $scale), [single](18 * $scale), [single](38 * $scale))
    $g.DrawLine($divider, [single](243 * $scale), [single](14 * $scale), [single](243 * $scale), [single](40 * $scale))
    $divider.Dispose()
    $border = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(180, 207, 194, 221), [single][Math]::Max(1, $scale))
    $path = Get-RoundPath ($s.ClientSize.Width - 1) ($s.ClientSize.Height - 1) ([int]($s.ClientSize.Height * 0.48))
    $g.DrawPath($border, $path)
    $path.Dispose(); $border.Dispose()
    $state = $g.Save()
    $g.TranslateTransform([single](2 * $scale), [single](2 * $scale))
    $inner = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(85, 246, 238, 255), [single][Math]::Max(1, $scale * 0.55))
    $path = Get-RoundPath ([int]($s.ClientSize.Width - 4 * $scale)) ([int]($s.ClientSize.Height - 4 * $scale)) ([int]($s.ClientSize.Height * 0.42))
    $g.DrawPath($inner, $path)
    $path.Dispose(); $inner.Dispose(); $g.Restore($state)
})
Write-UiLog 'FORM BUILT'

if ($SelfTest) {
    $wa = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
    Write-UiLog ('SELFTEST OK screen=' + $wa.Width + 'x' + $wa.Height + ' controls=' + $form.Controls.Count)
} else {
    # 必须用主窗体消息循环：ShowDialog 是模态的，Hide() 会直接把整个程序关掉，
    # 这就是之前点最小化后窗口和托盘图标一起消失的原因
    try {
        $form.Add_FormClosed({
            [RemoteKeys]::Stop()
            foreach ($font in $script:WidgetFonts.Values) { $font.Dispose() }
            if ($script:Tray -ne $null) { $script:Tray.Visible = $false; $script:Tray.Dispose(); $script:Tray = $null }
        })
        [System.Windows.Forms.Application]::Run($form)
    } catch {
        Write-UiLog ('RUN error ' + $_.Exception.Message)
    }
    Write-UiLog 'CLOSED'
}
