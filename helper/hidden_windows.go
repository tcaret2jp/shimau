package main

import (
	"io/fs"
	"syscall"
)

// isHidden はエクスプローラーで隠されているフォルダか（隠し属性・システム属性）
func isHidden(fi fs.FileInfo) bool {
	d, ok := fi.Sys().(*syscall.Win32FileAttributeData)
	return ok && d.FileAttributes&(syscall.FILE_ATTRIBUTE_HIDDEN|syscall.FILE_ATTRIBUTE_SYSTEM) != 0
}
