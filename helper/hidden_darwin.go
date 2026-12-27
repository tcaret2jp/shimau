package main

import (
	"io/fs"
	"syscall"
)

const ufHidden = 0x8000 // <sys/stat.h> の UF_HIDDEN

// isHidden は Finder で隠されているフォルダか（名前が . で始まるものは isFolderName で除く）
func isHidden(fi fs.FileInfo) bool {
	st, ok := fi.Sys().(*syscall.Stat_t)
	return ok && st.Flags&ufHidden != 0
}
