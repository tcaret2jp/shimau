package main

import (
	"io/fs"
	"strconv"
	"syscall"
)

// fileID はファイルの実体の番号（Linux は開発中の確認用）
func fileID(_ string, fi fs.FileInfo) string {
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !ok {
		return ""
	}
	return strconv.FormatUint(st.Ino, 10)
}
