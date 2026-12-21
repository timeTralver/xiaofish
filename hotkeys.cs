using System;
using System.Collections.Concurrent;
using System.Runtime.InteropServices;

public static class RemoteKeys
{
    private delegate IntPtr HookProc(int code, IntPtr message, IntPtr data);
    [DllImport("user32.dll", SetLastError = true)] private static extern IntPtr SetWindowsHookEx(int id, HookProc callback, IntPtr module, uint thread);
    [DllImport("user32.dll")] private static extern bool UnhookWindowsHookEx(IntPtr hook);
    [DllImport("user32.dll")] private static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr message, IntPtr data);
    [DllImport("user32.dll")] private static extern short GetAsyncKeyState(int key);
    [DllImport("shcore.dll")] private static extern int SetProcessDpiAwareness(int awareness);
    private static readonly HookProc Callback = Handle;
    private static readonly ConcurrentQueue<int> Events = new ConcurrentQueue<int>();
    private static readonly bool[] Captured = new bool[256];
    private static IntPtr hook;
    private static bool enabled, toggleHeld;
    public static bool Enabled { get { return enabled; } }
    // 让窗口按显示器实际像素绘制，避免系统放大小位图造成模糊。
    public static void PreserveDisplayScale() { SetProcessDpiAwareness(1); }
    public static int Next() { int value; return Events.TryDequeue(out value) ? value : 0; }
    public static void Start() { hook = SetWindowsHookEx(13, Callback, IntPtr.Zero, 0); if (hook == IntPtr.Zero) throw new System.ComponentModel.Win32Exception(); }
    public static void Stop() { if (hook != IntPtr.Zero) UnhookWindowsHookEx(hook); hook = IntPtr.Zero; }
    private static bool Down(int key) { return (GetAsyncKeyState(key) & 0x8000) != 0; }
    private static IntPtr Handle(int code, IntPtr message, IntPtr data)
    {
        if (code < 0) return CallNextHookEx(hook, code, message, data);
        int key = Marshal.ReadInt32(data), msg = message.ToInt32();
        if (key < 0 || key > 255) return CallNextHookEx(hook, code, message, data);
        bool down = msg == 0x100 || msg == 0x104, up = msg == 0x101 || msg == 0x105;
        if (up && key == 38 && toggleHeld) { toggleHeld = false; return (IntPtr)1; }
        if (up && Captured[key]) { Captured[key] = false; return (IntPtr)1; }
        if (down && key == 38 && Down(0x11) && Down(0x12)) {
            if (!toggleHeld) { enabled = !enabled; Events.Enqueue(4); toggleHeld = true; }
            return (IntPtr)1;
        }
        if (down && Captured[key]) return (IntPtr)1;
        if (down && enabled && (key == 37 || key == 39 || key == 40) && !Down(0x10) && !Down(0x11) && !Down(0x12) && !Down(0x5b) && !Down(0x5c)) {
            Captured[key] = true;
            Events.Enqueue(key == 37 ? 1 : key == 40 ? 2 : 3);
            return (IntPtr)1;
        }
        return CallNextHookEx(hook, code, message, data);
    }
}
