' Abre el ícono de Tablet Deck en la bandeja de Windows, que arranca el servidor del deck
' (y lo vuelve a levantar si se cae). Si el ícono ya está abierto, no hace nada. Log en deck.log
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = dir
sh.Run """" & dir & "\helper\decktray.exe""", 0, False
