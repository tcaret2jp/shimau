package main

// Mac：ヘルパーをアプリ（.app）ごと置く・アクセスの許可を確かめる（2026-12-26 追加）
//
// macOS は、Brave から起動されたヘルパーを Brave とは別のアプリとして扱い、
// ダウンロードフォルダなどへのアクセスをヘルパー自身の許可で判断する。
// 許可はアプリ単位（バンドル ID と署名）なので、アプリの外に取り出した実行ファイルには効かず、
// 裏で動くヘルパーは確認の画面も出せない。そのため
//   - ヘルパーはアプリごと置き、Brave にはアプリの中の実行ファイルを登録する
//   - インストール・更新のあとに、アプリとして開いた状態でフォルダを開き、macOS の確認を出す

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

const (
	bundleName = "shimau ヘルパー.app"
	bundleID   = "com.shimau.helper"
)

// runningBundle は今動いているヘルパーのアプリ（.app）の場所。アプリの中でなければ空文字
func runningBundle() string {
	p, err := os.Executable()
	if err != nil {
		return ""
	}
	if q, err := filepath.EvalSymlinks(p); err == nil {
		p = q
	}
	b := filepath.Dir(filepath.Dir(filepath.Dir(p))) // X.app/Contents/MacOS/shimau-helper → X.app
	if filepath.Ext(b) != ".app" || filepath.Base(filepath.Dir(p)) != "MacOS" {
		return ""
	}
	return b
}

// placeBundle は今動いているアプリを in.bundle にコピーする（すでにそこから動いているなら何もしない）
func placeBundle(in *installer) error {
	src := runningBundle()
	if src == "" {
		return errors.New("ヘルパーのアプリ（shimau ヘルパー）から開いてください")
	}
	if sameDir(src, in.bundle) {
		return nil
	}
	tmp, newApp, err := stageBundle(filepath.Dir(in.bundle))
	if err != nil {
		return fmt.Errorf("ヘルパーを置くフォルダを作れませんでした（%v）", err)
	}
	keep := false
	defer func() {
		if !keep {
			os.RemoveAll(tmp)
		}
	}()
	// ditto はアプリの署名・属性をそのまま写す
	if out, err := exec.Command("ditto", src, newApp).CombinedOutput(); err != nil {
		return fmt.Errorf("ヘルパーをコピーできませんでした（%v: %s）", err, strings.TrimSpace(string(out)))
	}
	keep, err = swapBundle(newApp, in.bundle, tmp, in.exeName)
	return err
}

// stageBundle は置き場所と同じフォルダに作業用のフォルダを作る（入れ替えを同じドライブ内の名前変更で済ませるため）
func stageBundle(parent string) (tmp, newApp string, err error) {
	if err := os.MkdirAll(parent, 0o755); err != nil {
		return "", "", err
	}
	tmp, err = os.MkdirTemp(parent, ".shimau-helper-new-")
	if err != nil {
		return "", "", err
	}
	return tmp, filepath.Join(tmp, bundleName), nil
}

// checkOurBundle は p が shimau ヘルパーのアプリか確かめる（同じ名前のほかのアプリ・フォルダ・リンクを起動・置き換え・削除しないため）。
// 形（フォルダ・リンクでない・実行ファイル）に加えて、Info.plist のバンドル ID も見る（PlistBuddy は macOS 11 にもある）
func checkOurBundle(p, exeName string) error {
	if err := checkBundleShape(p, exeName); err != nil {
		return err
	}
	out, err := exec.Command("/usr/libexec/PlistBuddy", "-c", "Print :CFBundleIdentifier", filepath.Join(p, "Contents", "Info.plist")).Output()
	if err != nil || strings.TrimSpace(string(out)) != bundleID {
		return fmt.Errorf("%s は shimau ヘルパーのアプリではありません", p)
	}
	return nil
}

// swapBundle は newApp を dst に入れ替える。古いものは tmp/old.app に退避し、失敗したら元に戻す。
// 元に戻せなかったときは keep=true（退避した古いアプリが tmp にあるので、呼び出し側は tmp を消さない）
func swapBundle(newApp, dst, tmp, exeName string) (keep bool, err error) {
	if err := checkOurBundle(newApp, exeName); err != nil {
		return false, errors.New("新しいヘルパーのアプリが壊れています")
	}
	// 「隔離」属性を外す（Brave から起動するときに止められないように）
	_ = exec.Command("xattr", "-dr", "com.apple.quarantine", newApp).Run()
	old := ""
	if _, err := os.Lstat(dst); err == nil {
		if err := checkOurBundle(dst, exeName); err != nil {
			return false, fmt.Errorf("%v。名前を変えるか移動してから、もう一度開いてください", err)
		}
		old = filepath.Join(tmp, "old.app")
		if err := os.Rename(dst, old); err != nil {
			return false, fmt.Errorf("ヘルパーを置き換えられませんでした（%v）", err)
		}
	}
	if err := os.Rename(newApp, dst); err != nil {
		if old != "" {
			if rerr := os.Rename(old, dst); rerr != nil {
				return true, fmt.Errorf("ヘルパーを置き換えられず、元にも戻せませんでした。古いヘルパーは %s にあります（%v / %v）", old, err, rerr)
			}
		}
		return false, fmt.Errorf("ヘルパーを置き換えられませんでした（%v）", err)
	}
	return false, nil
}

// accessTargets は、ヘルパーが開けないと困るフォルダ（ダウンロードフォルダと、登録済みの保存先）
func accessTargets() []string {
	dirs := defaultDownloadDirs()
	if a, err := newApp(); err == nil {
		if c, err := a.loadConfig(); err == nil {
			dirs = append(dirs, c.ExtraDownloadDirs...)
			dirs = append(dirs, c.Destinations...)
			dirs = append(dirs, c.ExtensionDir)
		}
	}
	var out []string
	seen := map[string]bool{}
	for _, d := range dirs {
		if d = expandHome(d); d != "" && !seen[d] {
			seen[d] = true
			out = append(out, d)
		}
	}
	return out
}

// deniedDirs は、中を読めない（macOS に止められている）フォルダ。つながっていない保存先は数えない。
// 許可がまだ決まっていなければ、ここで macOS の確認が出る（アプリとして開かれているとき）
func deniedDirs(dirs []string) []string {
	var denied []string
	for _, d := range dirs {
		if errors.Is(probeDir(d), fs.ErrPermission) {
			denied = append(denied, d)
		}
	}
	return denied
}

// probeDir はフォルダの中を 1 つ読んでみる（空のフォルダは nil）
func probeDir(d string) error {
	f, err := os.Open(d)
	if err != nil {
		return err
	}
	defer f.Close()
	if _, err := f.Readdirnames(1); err != nil && !errors.Is(err, io.EOF) {
		return err
	}
	return nil
}

const privacySettingsURL = "x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders"

// grantAccess はダウンロードフォルダと保存先を開けるか確かめる。開けなければ、設定の案内を出して false。
// quiet なら、開けたときは何も出さない。result を渡すと、結果（ok / denied）をそのファイルに書く（インストーラーが待っている）
func grantAccess(quiet bool, result string) bool {
	return grantAccessMode(quiet, result, false)
}

// grantAccessMode：auto（ヘルパーが自動で開いた）なら、拒否されていても「設定を開く」の案内は 1 日 1 回まで
func grantAccessMode(quiet bool, result string, auto bool) bool {
	if result != "" {
		_ = os.WriteFile(result, []byte("started"), 0o600) // インストーラーに「起動した」と知らせる
	}
	denied := deniedDirs(accessTargets())
	if result != "" {
		r := "ok"
		if len(denied) > 0 {
			r = "denied"
		}
		if err := os.WriteFile(result, []byte(r), 0o600); err != nil {
			log.Printf("grantAccess: 結果を書けませんでした: %v", err)
		}
	}
	if len(denied) == 0 {
		if !quiet {
			notify("ダウンロードフォルダと保存先の中を開けることを確かめました。")
		}
		return true
	}
	home, _ := os.UserHomeDir()
	var list []string
	for _, d := range denied {
		if home != "" && strings.HasPrefix(d, home+"/") {
			d = "~" + d[len(home):]
		}
		list = append(list, "・"+d)
	}
	if auto {
		in, err := newInstaller()
		if err != nil {
			return false
		}
		if ok, _ := stampOnce(filepath.Join(in.dir, ".access-dialog"), accessDialogInterval, func() error { return nil }); !ok {
			return false
		}
	}
	msg := "shimau ヘルパーが次のフォルダを開けません（macOS に止められています）。\n\n" + strings.Join(list, "\n") +
		"\n\n「設定を開く」→「shimau ヘルパー」のダウンロードフォルダなどをオンにしてください。" +
		"一覧にないときは、フルディスクアクセスに「shimau ヘルパー」（ホームの「アプリケーション」フォルダにあります）を追加してください。"
	if dialog(msg, []string{"閉じる", "設定を開く"}, "", "caution") == "設定を開く" {
		_ = exec.Command("open", privacySettingsURL).Run()
	}
	return false
}

// confirmAccess はインストールのあと、入れたアプリ自身を開いて許可を確かめさせ、結果を待つ。
// macOS の許可はアプリ単位なので、ダウンロードしたインストーラーではなく、Brave から使われるアプリで確かめる
func confirmAccess(in *installer) bool {
	f, err := os.CreateTemp("", "shimau-grant-*.txt")
	if err != nil {
		return grantAccess(true, "")
	}
	result := f.Name()
	f.Close()
	os.Remove(result) // アプリが書いたら「終わった」とわかるように、いったん消す
	defer os.Remove(result)
	if err := startGrant(in.bundle, true, result); err != nil {
		log.Printf("confirmAccess: %v", err)
		return grantAccess(true, "") // 開けなければ、このインストーラーで確かめる
	}
	// 入れたアプリが起動したら "started" を書く。15 秒たっても書かれなければ、このインストーラーで確かめる
	started := false
	for deadline := time.Now().Add(15 * time.Second); time.Now().Before(deadline); time.Sleep(300 * time.Millisecond) {
		if b, err := os.ReadFile(result); err == nil && len(b) > 0 {
			started = true
			break
		}
	}
	if !started {
		log.Printf("confirmAccess: 入れたアプリが起動しませんでした")
		return grantAccess(true, "")
	}
	// macOS の確認に答えるまで待つ（最大 10 分）
	for deadline := time.Now().Add(10 * time.Minute); time.Now().Before(deadline); time.Sleep(300 * time.Millisecond) {
		if b, err := os.ReadFile(result); err == nil {
			switch strings.TrimSpace(string(b)) {
			case "ok":
				return true
			case "denied":
				return false // 案内は確かめたアプリが出した
			}
		}
	}
	showError("フォルダへのアクセスの確認が終わりませんでした。\n\nあとで、shimau の通知の「許可する」から、もう一度確かめてください。")
	return false
}

// autoRequestAccess は、許可がなくて止められたときに、ヘルパーが自分からアプリとして開き直して macOS の確認を出す。
// Brave から起動されたヘルパーは裏で動いているため、そのままでは確認を出せない。
// 何度も出さないよう 10 分に 1 回まで。いくつものヘルパーが同時に動いても 1 回だけになるよう、ファイルのロックの中で決める。
// 確認を出すアプリを開けたときだけ true（出したばかり・開けなかったときは false：拡張機能は「許可する」ボタンを出す）
func autoRequestAccess() bool {
	in, err := newInstaller()
	if err != nil {
		return false
	}
	app := in.bundle
	if checkOurBundle(app, in.exeName) != nil {
		if app = runningBundle(); app == "" {
			return false // アプリとして入っていない（古い置き方）：入れ直しの案内は拡張機能が出す
		}
	}
	if err := os.MkdirAll(in.dir, 0o700); err != nil {
		return false
	}
	ok, err := stampOnce(filepath.Join(in.dir, ".access-requested"), accessRequestInterval, func() error {
		return startGrant(app, true, "", "--auto")
	})
	if err != nil {
		log.Printf("autoRequestAccess: %v", err)
	}
	return ok
}

const (
	accessRequestInterval = 10 * time.Minute
	accessDialogInterval  = 24 * time.Hour // 自動で開いたときに「設定を開く」の案内を出す間隔（拒否されたあと、何度も出さない）
)

// stampOnce は、前回から interval たっていれば fn を実行して時刻を記録する（ロックの中で判定・記録するので、同時に動いても 1 回）。
// fn が失敗したら記録を元に戻す。fn を実行して成功したときだけ true
func stampOnce(stamp string, interval time.Duration, fn func() error) (bool, error) {
	f, err := os.OpenFile(stamp, os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		return false, err
	}
	defer f.Close()
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX); err != nil {
		return false, err
	}
	defer syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
	old, _ := io.ReadAll(f)
	if t, err := time.Parse(time.RFC3339, strings.TrimSpace(string(old))); err == nil && time.Since(t) < interval && time.Since(t) >= 0 {
		return false, nil
	}
	write := func(b []byte) error {
		if err := f.Truncate(0); err != nil {
			return err
		}
		_, err := f.WriteAt(b, 0)
		return err
	}
	if err := write([]byte(time.Now().Format(time.RFC3339))); err != nil {
		return false, err
	}
	if err := fn(); err != nil {
		_ = write(old)
		return false, err
	}
	return true, nil
}

// checkAccess はダウンロードフォルダと保存先を開けるか確かめ、開けないものがあれば、自分から macOS の確認を出す
func checkAccess() map[string]any {
	denied := deniedDirs(accessTargets())
	out := map[string]any{"denied": denied}
	if len(denied) > 0 {
		out["grant"] = autoRequestAccess()
	} else {
		out["denied"] = []string{}
	}
	return out
}

// requestAccess は、入っているヘルパーをアプリとして開き直して、許可の確認を出す。
// Brave から起動されたヘルパーは裏で動いているため、macOS の確認を出せない
func requestAccess() error {
	in, err := newInstaller()
	if err != nil {
		return err
	}
	app := in.bundle
	if _, err := os.Stat(in.exe()); err != nil {
		if app = runningBundle(); app == "" {
			return errc("NOT_INSTALLED", "ヘルパーのアプリが見つかりません。新しいヘルパーを入れ直してください")
		}
	}
	if err := startGrant(app, false, ""); err != nil {
		return errc("ERROR", "ヘルパーを開けませんでした: %v", err)
	}
	return nil
}

// startGrant はヘルパーをアプリとして開いて、許可を確かめさせる（許可がなければ macOS の確認が出る）。
// Brave から起動されたヘルパーは裏で動いているため、自分では確認を出せない。
// result を渡すと、結果（ok / denied）をそのファイルに書かせる
func startGrant(app string, quiet bool, result string, extra ...string) error {
	args := []string{"-n", "-a", app, "--args", "--grant"}
	args = append(args, extra...)
	if quiet {
		args = append(args, "--quiet")
	}
	if result != "" {
		args = append(args, "--result="+result)
	}
	if out, err := exec.Command("open", args...).CombinedOutput(); err != nil {
		return fmt.Errorf("%v %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}

// replaceInstalledHelper は更新で、入っているヘルパーのアプリを新しい版（アプリの zip）に置き換える。
// 実行ファイルだけを差し替えると、アプリの署名（Info.plist の版など）と食い違うため、アプリごと入れ替える。
// 新しい版が起動しなければ元に戻す
func replaceInstalledHelper(zipBytes []byte, want string) error {
	in, err := newInstaller()
	if err != nil {
		return err
	}
	if _, err := os.Stat(in.exe()); err != nil {
		return errc("ERROR", "インストール済みのヘルパーが見つかりません: %s", in.bundle)
	}
	tmp, _, err := stageBundle(filepath.Dir(in.bundle))
	if err != nil {
		return errc("ERROR", "作業用のフォルダを作れませんでした: %v", err)
	}
	keep := false
	defer func() {
		if !keep {
			os.RemoveAll(tmp)
		}
	}()
	zp := filepath.Join(tmp, "app.zip")
	if err := os.WriteFile(zp, zipBytes, 0o600); err != nil {
		return errc("ERROR", "%v", err)
	}
	x := filepath.Join(tmp, "x")
	if out, err := exec.Command("ditto", "-x", "-k", zp, x).CombinedOutput(); err != nil {
		return errc("BAD_FILE", "ヘルパーの zip を展開できませんでした: %v %s", err, strings.TrimSpace(string(out)))
	}
	newApp := filepath.Join(x, bundleName)
	// Brave から起動されたヘルパーが書いたファイルには「隔離」属性が付き、そのままでは試しに起動するところで macOS に止められる。
	// 中身は署名（Ed25519）と SHA-256 で確かめてあるので、起動する前に外す
	_ = exec.Command("xattr", "-dr", "com.apple.quarantine", newApp).Run()
	if got := exeVersion(filepath.Join(newApp, "Contents", "MacOS", in.exeName)); got != want {
		return errc("BAD_FILE", "新しいヘルパーが起動しませんでした（%q）", got)
	}
	if keep, err = swapBundle(newApp, in.bundle, tmp, in.exeName); err != nil {
		return errc("ERROR", "%v", err)
	}
	if got := exeVersion(in.exe()); got != want {
		// 置いたあとで起動しない：元に戻す（戻せなければ、古いアプリを消さずに場所を知らせる）
		old := filepath.Join(tmp, "old.app")
		if rerr := os.Rename(in.bundle, filepath.Join(tmp, "bad.app")); rerr == nil {
			if rerr = os.Rename(old, in.bundle); rerr == nil {
				return errc("BAD_FILE", "新しいヘルパーが起動しませんでした（%q）。元の版に戻しました", got)
			}
		}
		keep = true
		return errc("BAD_FILE", "新しいヘルパーが起動せず、元にも戻せませんでした。古いヘルパーは %s にあります（%q）", old, got)
	}
	// 署名が変わるので、macOS の許可が外れていることがある。アプリとして開いて確かめる（外れていれば確認が出る）
	if err := startGrant(in.bundle, true, ""); err != nil {
		log.Printf("replaceInstalledHelper: 許可の確認を開けませんでした: %v", err)
	}
	return nil
}
