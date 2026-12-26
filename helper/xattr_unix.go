//go:build darwin || linux

package main

import (
	"bytes"
	"fmt"
	"os"

	"golang.org/x/sys/unix"
)

// quarantineAttr は Mac のダウンロード元の印。これがあると、初めて開くときに Gatekeeper が確認する
const quarantineAttr = "com.apple.quarantine"

// copyXattrs は開いている src の拡張属性を dst に写す（別ドライブへのコピーで消えないように）。
// 開いたファイルから読むので、コピーした中身と同じファイルの属性になる。
// 対応していない保存先（一部のクラウドなど）では、できる分だけ写す。
// 隔離属性を写せなかったときも移動は続ける（v0.3.0 までと同じ。止めると、その保存先へは一切移動できなくなるため）。記録だけ残す。
func copyXattrs(src, dst *os.File) error {
	sfd, dfd := int(src.Fd()), int(dst.Fd())
	size, err := unix.Flistxattr(sfd, nil)
	if err != nil {
		fmt.Fprintf(os.Stderr, "shimau-helper: 拡張属性を読めませんでした: %v\n", err)
		return nil
	}
	if size <= 0 {
		return nil // 属性がない
	}
	buf := make([]byte, size)
	n, err := unix.Flistxattr(sfd, buf)
	if err != nil {
		fmt.Fprintf(os.Stderr, "shimau-helper: 拡張属性を読めませんでした: %v\n", err)
		return nil
	}
	for _, name := range bytes.Split(buf[:n], []byte{0}) {
		if len(name) == 0 {
			continue
		}
		attr := string(name)
		if err := copyOneXattr(sfd, dfd, attr); err != nil && attr == quarantineAttr {
			fmt.Fprintf(os.Stderr, "shimau-helper: ダウンロード元の印（%s）を保存先に残せませんでした: %v\n", attr, err)
		}
	}
	return nil
}

func copyOneXattr(sfd, dfd int, attr string) error {
	vsize, err := unix.Fgetxattr(sfd, attr, nil)
	if err != nil {
		return err
	}
	val := make([]byte, vsize)
	if vsize > 0 {
		if vsize, err = unix.Fgetxattr(sfd, attr, val); err != nil {
			return err
		}
	}
	return unix.Fsetxattr(dfd, attr, val[:vsize], 0)
}
