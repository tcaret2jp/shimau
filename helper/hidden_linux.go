package main

import "io/fs"

// Linux には隠し属性がない（名前が . で始まるものは isFolderName で除く）
func isHidden(fs.FileInfo) bool { return false }
