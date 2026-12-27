package main

import (
	"io/fs"
	"strconv"
	"syscall"

	"golang.org/x/sys/unix"
)

// fileID はファイルの実体の番号。APFS / HFS+ 以外（FAT・ネットワーク・クラウド）では、番号が変わることがあるので使わない
func fileID(path string, fi fs.FileInfo) string {
	var v unix.Statfs_t
	if unix.Statfs(path, &v) != nil {
		return ""
	}
	if t := unix.ByteSliceToString(v.Fstypename[:]); t != "apfs" && t != "hfs" {
		return ""
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !ok {
		return ""
	}
	return strconv.FormatUint(st.Ino, 10)
}
