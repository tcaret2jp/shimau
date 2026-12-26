//go:build !(darwin || linux)

package main

import "os"

// copyXattrs は Windows では何もしない（ダウンロード元の情報は別の仕組みで、今は写さない）
func copyXattrs(src, dst *os.File) error { return nil }
