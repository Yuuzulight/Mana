using System;
using System.Linq;
using System.Runtime.InteropServices;
using System.Windows.Automation;

static class NativePatterns
{
    // Sparse IUnknown interfaces from the Windows SDK UIAutomationClient.h.
    // _VtblGap skips unused slots. IUIAutomation2 slots 6 / 59 are
    // ElementFromHandle and put_AutoSetFocus. Element slots 4 / 16 are
    // GetRuntimeId and GetCurrentPattern. Each pattern starts at slot 3.
    [ComImport, Guid("34723aff-0c9d-49d0-9896-7ab52df8cd8a"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface Client
    {
        void _VtblGap1_3();
        Element ElementFromHandle(nint hwnd);
        void _VtblGap2_52();
        void SetAutoFocus([MarshalAs(UnmanagedType.Bool)] bool enabled);
    }
    [ComImport, Guid("d22108aa-8ac5-49a5-837b-37bbb3d7591e"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface Element
    {
        void _VtblGap1_1();
        [return: MarshalAs(UnmanagedType.SafeArray, SafeArraySubType = VarEnum.VT_I4)]
        int[] GetRuntimeId();
        void _VtblGap2_11();
        [return: MarshalAs(UnmanagedType.IUnknown)]
        object GetCurrentPattern(int id);
    }
    [ComImport, Guid("a94cd8b1-0844-4cd6-9d2d-640537ab39e9"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface Value { void SetValue([MarshalAs(UnmanagedType.BStr)] string text); }
    [ComImport, Guid("fb377fbe-8ea6-46d5-9c73-6499642d3059"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface Invoke { void InvokeControl(); }

    static readonly Client client = (Client)Activator.CreateInstance(Type.GetTypeFromCLSID(
        new Guid("e22ad333-b25f-460c-83d0-0581107395c9"), true)!)!;
    static NativePatterns() => client.SetAutoFocus(WindowGuard.Test && Fixture.CompareFocus);

    public static Action Bind(AutomationElement e, nint root, string? text)
    {
        nint hwnd = e.Current.NativeWindowHandle;
        var target = WindowGuard.Check(root);
        if (hwnd == 0 || WindowGuard.GetAncestor(hwnd, 2) != root ||
            WindowGuard.GetWindowThreadProcessId(hwnd, out int pid) == 0 || pid != target.Pid)
            throw new Exception();
        var element = client.ElementFromHandle(hwnd);
        if (!element.GetRuntimeId().SequenceEqual(e.GetRuntimeId())) throw new Exception();
        if (text != null)
        {
            var value = (Value)element.GetCurrentPattern(ValuePattern.Pattern.Id);
            return () => value.SetValue(text);
        }
        return ((Invoke)element.GetCurrentPattern(InvokePattern.Pattern.Id)).InvokeControl;
    }
}
