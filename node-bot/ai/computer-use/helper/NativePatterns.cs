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
        void _VtblGap2_7();
        Walker ControlViewWalker();
        void _VtblGap3_43();
        [return: MarshalAs(UnmanagedType.Bool)]
        bool GetAutoFocus();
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

    [ComImport, Guid("4042c624-389c-4afc-a630-9df854a541fc"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface Walker
    {
        void _VtblGap1_1();
        Element? First(Element parent);
        void _VtblGap2_1();
        Element? Next(Element child);
    }
    [ComImport, Guid("94cf8058-9b8d-4ab9-8bfd-4cd0a33c8c70"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface TogglePatternNative { void Toggle(); }
    [ComImport, Guid("a8efa66a-0fda-421a-9194-38021f3578ea"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface SelectionItemPatternNative { void Select(); }
    [ComImport, Guid("88f4d42a-e881-459d-a77c-73bbbb7e02dc"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface ScrollPatternNative { void Scroll(ScrollAmount horizontal, ScrollAmount vertical); }

    static readonly Client client = (Client)Activator.CreateInstance(Type.GetTypeFromCLSID(
        new Guid("e22ad333-b25f-460c-83d0-0581107395c9"), true)!)!;
    static NativePatterns()
    {
        bool autoFocus = WindowGuard.Test && Fixture.CompareFocus;
        client.SetAutoFocus(autoFocus);
        if (client.GetAutoFocus() != autoFocus) throw new Exception();
    }

    public static Action Bind(AutomationElement e, nint root, string? text, string method = "", ScrollAmount amount = ScrollAmount.NoAmount)
    {
        var owner = e.Current.NativeWindowHandle == 0 ? TreeWalker.ControlViewWalker.GetParent(e) : e;
        nint hwnd = owner.Current.NativeWindowHandle;
        var target = WindowGuard.Check(root);
        if (hwnd == 0 || WindowGuard.GetAncestor(hwnd, 2) != root ||
            WindowGuard.GetWindowThreadProcessId(hwnd, out int pid) == 0 || pid != target.Pid)
            throw new Exception();
        var element = client.ElementFromHandle(hwnd);
        if (!element.GetRuntimeId().SequenceEqual(owner.GetRuntimeId())) throw new Exception();
        if (owner != e)
        {
            var walker = client.ControlViewWalker();
            var id = e.GetRuntimeId();
            var child = walker.First(element);
            int remaining = 256;
            while (child != null && !child.GetRuntimeId().SequenceEqual(id) && --remaining > 0)
                child = walker.Next(child);
            if (child == null || remaining == 0) throw new Exception();
            element = child;
        }
        if (method == "toggle") return ((TogglePatternNative)element.GetCurrentPattern(TogglePattern.Pattern.Id)).Toggle;
        if (method == "select") return ((SelectionItemPatternNative)element.GetCurrentPattern(SelectionItemPattern.Pattern.Id)).Select;
        if (method == "scroll")
        {
            var pattern = (ScrollPatternNative)element.GetCurrentPattern(ScrollPattern.Pattern.Id);
            return () => pattern.Scroll(ScrollAmount.NoAmount, amount);
        }
        if (text != null)
        {
            var value = (Value)element.GetCurrentPattern(ValuePattern.Pattern.Id);
            return () => value.SetValue(text);
        }
        return ((Invoke)element.GetCurrentPattern(InvokePattern.Pattern.Id)).InvokeControl;
    }
}
