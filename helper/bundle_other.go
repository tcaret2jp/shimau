//go:build !darwin

package main

import "errors"

// Mac 以外ではアプリ（.app）にしない・アクセスの許可の確認もない

func placeBundle(in *installer) error {
	return errors.New("Mac 以外ではアプリとしてインストールしません")
}

func grantAccess(quiet bool, result string) bool { return true }

func grantAccessMode(quiet bool, result string, auto bool) bool { return true }

func confirmAccess(in *installer) bool { return true }

func requestAccess() error { return errc("BAD_REQUEST", "この OS では不要です") }

// replaceInstalledHelper は更新で、入っているヘルパー（実行ファイル）を新しい版に置き換える
func replaceInstalledHelper(bin []byte, want string) error { return replaceHelper(bin, want) }

// checkOurBundle は Mac 以外では形だけを見る（アプリにはしないので、テスト用）
func checkOurBundle(p, exeName string) error { return checkBundleShape(p, exeName) }

func autoRequestAccess() bool { return false }

func checkAccess() map[string]any { return map[string]any{"denied": []string{}} }
