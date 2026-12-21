' hidden launcher: no console window at all
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
dir_ = fso.GetParentFolderName(WScript.ScriptFullName)
If Not fso.FolderExists(dir_ + "\temp") Then fso.CreateFolder(dir_ + "\temp")
sh.CurrentDirectory = dir_
sh.Environment("Process")("TEMP") = dir_ + "\temp"
sh.Environment("Process")("TMP") = dir_ + "\temp"
sh.Run "powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File """ + dir_ + "\remote.ps1""", 0, False
