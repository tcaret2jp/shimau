package main

import (
	"fmt"
	"io/fs"

	"golang.org/x/sys/windows"
)

// fileID はファイルの実体の番号。NTFS 以外（FAT・ネットワーク・クラウド）では、番号が変わることがあるので使わない
func fileID(path string, _ fs.FileInfo) string {
	p, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return ""
	}
	h, err := windows.CreateFile(p, windows.FILE_READ_ATTRIBUTES,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE, nil, windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return ""
	}
	defer windows.CloseHandle(h)
	var name [32]uint16
	if windows.GetVolumeInformationByHandle(h, nil, 0, nil, nil, nil, &name[0], uint32(len(name))) != nil ||
		windows.UTF16ToString(name[:]) != "NTFS" {
		return ""
	}
	var d windows.ByHandleFileInformation
	if windows.GetFileInformationByHandle(h, &d) != nil {
		return ""
	}
	return fmt.Sprintf("%08x%08x", d.FileIndexHigh, d.FileIndexLow)
}
