package main

// ダブルクリックで開かれたときの「インストーラー」としての動き。
// ヘルパー自身を決まった場所へコピーし、Brave にヘルパーの場所を登録する。
// ターミナルを使わずに入れられるようにするため（2026-11-18）。

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

const (
	hostName = "com.shimau.helper"
	extID    = "clnofopcnjnjgknoflaipaohdofeolng"
)

// isNativeMessaging は Brave から起動されたかどうか（Brave は拡張機能の origin を引数に渡す）
func isNativeMessaging(args []string) bool {
	for _, a := range args[1:] {
		if strings.HasPrefix(a, "chrome-extension://") {
			return true
		}
	}
	return false
}

type installer struct {
	dir     string // ヘルパーを置くフォルダ（Mac では設定ファイルのフォルダ）
	exeName string // ヘルパーのファイル名
	// Mac：ヘルパーをアプリ（.app）ごと置く場所。空なら dir/exeName に実行ファイルだけを置く。
	// Mac の「ファイルとフォルダ」「フルディスクアクセス」の許可はアプリ単位なので、アプリの外の実行ファイルには効かない（2026-12-26）
	bundle string
	// 以前の版が置いた実行ファイル（入れ直し・削除のときに消す）
	legacyExes   []string
	manifestDirs []string                    // Brave 用の登録ファイル（マニフェスト）を書くフォルダ
	register     func(manifest string) error // Windows：レジストリに登録
	unregister   func() error                // Windows：レジストリから削除
}

func (in *installer) exe() string {
	if in.bundle != "" {
		return filepath.Join(in.bundle, "Contents", "MacOS", in.exeName)
	}
	return filepath.Join(in.dir, in.exeName)
}

func manifestJSON(exe string) ([]byte, error) {
	return json.MarshalIndent(map[string]any{
		"name":            hostName,
		"description":     "shimau helper",
		"path":            exe,
		"type":            "stdio",
		"allowed_origins": []string{"chrome-extension://" + extID + "/"},
	}, "", "  ")
}

// install はヘルパー本体をコピーし、Brave に登録する
func (in *installer) install(payload []byte) error {
	if err := os.MkdirAll(in.dir, 0o755); err != nil {
		return fmt.Errorf("フォルダを作れませんでした（%v）", err)
	}
	if in.bundle != "" {
		// Mac：アプリごと置く（実行ファイルだけを取り出すと、アプリの署名から外れ、macOS の許可も効かない）
		if err := placeBundle(in); err != nil {
			return err
		}
	} else {
		// 上書きすると Mac では古い署名情報と食い違って起動できなくなることがある。別名で書いてから置き換える
		// 一時ファイルは毎回別の名前にする（2 つ同時に開かれても、互いのファイルに書き込まない）
		tmp, err := writeTemp(in.dir, ".shimau-helper-*.new", payload, 0o755)
		if err != nil {
			return fmt.Errorf("ヘルパーを書き込めませんでした（%v）", err)
		}
		if err := os.Rename(tmp, in.exe()); err != nil {
			os.Remove(tmp)
			return fmt.Errorf("ヘルパーを置き換えられませんでした。Brave を終了してから、もう一度開いてください（%v）", err)
		}
		afterCopy(in.exe())
	}

	m, err := manifestJSON(in.exe())
	if err != nil {
		return err
	}
	for _, d := range in.manifestDirs {
		if err := os.MkdirAll(d, 0o755); err != nil {
			return fmt.Errorf("Brave に登録できませんでした（%v）", err)
		}
		p := filepath.Join(d, hostName+".json")
		if err := writeFileAtomic(p, m); err != nil {
			return fmt.Errorf("Brave に登録できませんでした（%v）", err)
		}
		if in.register != nil {
			if err := in.register(p); err != nil {
				return fmt.Errorf("Brave に登録できませんでした（%v）", err)
			}
		}
	}
	// 新しい場所への登録が全部済んでから、以前の置き場所のヘルパーを消す（途中で失敗しても、古い登録のまま使えるように）
	in.removeLegacy()
	return nil
}

// uninstall はヘルパーと登録を消す。設定ファイル（config.json）は残す
// ヘルパーを先に消す（Brave が使用中で消せないときは、登録を残してつながる状態のままにする）
func (in *installer) uninstall() error {
	if in.bundle != "" {
		if err := removeBundle(in.bundle, in.exeName); err != nil {
			return fmt.Errorf("ヘルパーを削除できませんでした（%v）", err)
		}
	} else if err := os.Remove(in.exe()); err != nil && !os.IsNotExist(err) {
		return fmt.Errorf("ヘルパーを削除できませんでした。Brave を終了してから、もう一度開いてください（%v）", err)
	}
	in.removeLegacy()
	for _, d := range in.manifestDirs {
		if err := os.Remove(filepath.Join(d, hostName+".json")); err != nil && !os.IsNotExist(err) {
			return err
		}
	}
	if in.unregister != nil {
		if err := in.unregister(); err != nil {
			return err
		}
	}
	os.Remove(in.dir) // 空のときだけ消える
	return nil
}

// installedVersion は入っているヘルパーの版。入っていなければ空文字（以前の置き場所にあればそれを見る）。
// Mac で置き場所に shimau ヘルパーではないアプリがあれば、その中身は起動しない（"?"：入れるときに止まる）
func (in *installer) installedVersion() string {
	if in.bundle != "" {
		if _, err := os.Lstat(in.bundle); err == nil {
			if checkOurBundle(in.bundle, in.exeName) != nil {
				return "?"
			}
		}
	}
	for _, p := range append([]string{in.exe()}, in.legacyExes...) {
		if _, err := os.Stat(p); err == nil {
			return exeVersion(p)
		}
	}
	return ""
}

// removeLegacy は以前の版が置いた実行ファイルを消す（今の置き場所と同じなら消さない）
func (in *installer) removeLegacy() {
	for _, p := range in.legacyExes {
		if p == in.exe() {
			continue
		}
		os.Remove(p)
		os.Remove(p + ".old")
	}
}

// removeBundle は Mac のヘルパーのアプリを消す。shimau ヘルパーのアプリ（checkOurBundle）だけを消す（ほかのアプリ・フォルダを消さないため）
func removeBundle(bundle, exeName string) error {
	if filepath.Ext(bundle) != ".app" {
		return fmt.Errorf("アプリではありません: %s", bundle)
	}
	if _, err := os.Lstat(bundle); os.IsNotExist(err) {
		return nil
	}
	if err := checkOurBundle(bundle, exeName); err != nil {
		return err
	}
	return os.RemoveAll(bundle)
}

// checkBundleShape はアプリの形か（フォルダで、リンクではなく、中にヘルパーの実行ファイルがある）
func checkBundleShape(p, exeName string) error {
	fi, err := os.Lstat(p)
	if err != nil {
		return err
	}
	if !fi.IsDir() || fi.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("%s は shimau ヘルパーのアプリではありません", p)
	}
	if efi, err := os.Lstat(filepath.Join(p, "Contents", "MacOS", exeName)); err != nil || !efi.Mode().IsRegular() {
		return fmt.Errorf("%s は shimau ヘルパーのアプリではありません", p)
	}
	return nil
}

// exeVersion はヘルパーを --version で起動して版を返す。起動できなければ "?"
func exeVersion(exe string) string {
	out, err := hidden(exec.Command(exe, "--version")).Output()
	if err != nil {
		return "?" // 壊れている：入れ直す
	}
	f := strings.Fields(string(out)) // "shimau-helper 0.2.0 (darwin/arm64)"
	if len(f) < 2 {
		return "?"
	}
	return f[1]
}

// writeTemp は dir に別名の一時ファイルを作って書き込み、そのパスを返す
func writeTemp(dir, pattern string, b []byte, mode os.FileMode) (string, error) {
	f, err := os.CreateTemp(dir, pattern)
	if err != nil {
		return "", err
	}
	tmp := f.Name()
	_, err = f.Write(b)
	if err == nil {
		err = f.Sync()
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		err = os.Chmod(tmp, mode)
	}
	if err != nil {
		os.Remove(tmp)
		return "", err
	}
	return tmp, nil
}

func writeFileAtomic(p string, b []byte) error {
	tmp, err := writeTemp(filepath.Dir(p), "."+filepath.Base(p)+"-*.tmp", b, 0o644)
	if err != nil {
		return err
	}
	if err := os.Rename(tmp, p); err != nil {
		os.Remove(tmp)
		return err
	}
	return nil
}

// payload はインストールするヘルパー本体。Windows のセットアップ版は中に埋め込んだものを使う
func payload() ([]byte, error) {
	if len(embeddedHelper) > 0 {
		return embeddedHelper, nil
	}
	p, err := os.Executable()
	if err != nil {
		return nil, err
	}
	if q, err := filepath.EvalSymlinks(p); err == nil {
		p = q
	}
	return os.ReadFile(p)
}

type choice int

const (
	choiceCancel choice = iota
	choiceReinstall
	choiceRemove
)

func runInstaller() {
	in, err := newInstaller()
	if err != nil {
		showError(err.Error())
		return
	}
	var data []byte
	if in.bundle == "" { // Mac はアプリごとコピーするので読み込まない
		if data, err = payload(); err != nil {
			showError(fmt.Sprintf("ヘルパーを読み込めませんでした（%v）", err))
			return
		}
	}
	cur := in.installedVersion()
	// 古いインストーラー（ダウンロードフォルダに残っていたものなど）で、新しい版を戻さない
	if cur != "" && cur != "?" && reVersion.MatchString(cur) && cmpVersion(cur, version) > 0 {
		showError(fmt.Sprintf("新しい shimau ヘルパー v%s がインストール済みのため、この古い版（v%s）は入れません。\n\nこのファイルは削除してかまいません。", cur, version))
		return
	}
	if cur == version {
		switch askReinstall(fmt.Sprintf("shimau ヘルパー v%s はインストール済みです。", version)) {
		case choiceCancel:
			return
		case choiceRemove:
			if err := in.uninstall(); err != nil {
				showError(err.Error())
				return
			}
			notify("shimau ヘルパーを削除しました。\n\n拡張機能も使わない場合は、brave://extensions から削除してください。")
			return
		}
	}
	if err := in.install(data); err != nil {
		showError(err.Error())
		return
	}
	// Mac：入れたアプリで、ダウンロードフォルダなどを開けるか確かめる（許可がなければ、ここで macOS の確認が出る）
	if !confirmAccess(in) {
		return // 許可されなかった：案内は確かめたアプリが出した
	}
	if cur != "" && cur != "?" && cur != version {
		notify(fmt.Sprintf("shimau ヘルパーを v%s に更新しました。", version))
		return
	}
	notify("インストールしました。\n\nBrave の「はじめての設定」画面に戻ってください。自動で次へ進みます。")
}
