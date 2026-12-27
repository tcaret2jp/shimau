package main

import (
	"fmt"
	"io"
	"os"
)

const zoneStream = ":Zone.Identifier"

// copyXattrs は「インターネットから来たファイル」の印（Mark of the Web）を写す。
// 印を付けられない保存先（FAT・クラウドなど）でも移動は続け、記録だけ残す
// （Mac の隔離属性と同じ扱い。止めると、その保存先へは一切移動できなくなるため）
func copyXattrs(src, dst *os.File) error {
	in, err := os.Open(src.Name() + zoneStream)
	if err != nil {
		return nil // 印がない
	}
	defer in.Close()
	b, err := io.ReadAll(io.LimitReader(in, 1<<20))
	if err == nil {
		err = os.WriteFile(dst.Name()+zoneStream, b, 0o600)
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "shimau-helper: ダウンロード元の印を保存先に残せませんでした: %v\n", err)
	}
	return nil
}
