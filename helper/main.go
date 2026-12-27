// shimau-helper: Brave 拡張「shimau」用のネイティブヘルパー。
//
// Native Messaging（標準入出力・4バイト長＋JSON）でコマンドを受け取り、
// ダウンロードフォルダ内のファイルを登録済みの保存先へ移動する。
// Brave が必要なときだけ起動し、常駐はしない。ネット通信は更新の確認とダウンロード（GitHub）だけ（update.go）。
// ダブルクリックで開くと、自分を決まった場所へコピーして Brave に登録する（install.go）。
package main

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"runtime"
	"strings"
)

const version = "0.4.5"

// 受け取るメッセージの上限（Chrome → ホストは最大 64MiB だが、ここでは十分小さくてよい）
const maxMessage = 1 << 20

type request struct {
	Cmd      string   `json:"cmd"`
	Src      string   `json:"src"`
	DestDir  string   `json:"destDir"`
	Paths    []string `json:"paths"`
	Path     string   `json:"path"`
	Reveal   bool     `json:"reveal"`
	StartDir string   `json:"startDir"`
	// 保存先のすぐ下のフォルダの名前（空なら保存先の直下）
	Sub string `json:"sub"`
	// 選んでもらっている間に別のファイルに入れ替わっていないかを確かめるための、元の大きさと更新時刻
	File *fileInfo `json:"file"`
	// applyUpdate：今の拡張機能の版
	ExtVersion string `json:"extVersion"`
}

// codeError はエラーコード付きのエラー（拡張側で日本語に変換する）
type codeError struct {
	Code string
	Msg  string
}

func (e *codeError) Error() string { return e.Code + ": " + e.Msg }

func errc(code, format string, a ...any) error {
	return &codeError{Code: code, Msg: fmt.Sprintf(format, a...)}
}

func main() {
	log.SetFlags(0)
	log.SetPrefix("shimau-helper: ")
	if len(os.Args) > 1 && (os.Args[1] == "--version" || os.Args[1] == "-v") {
		fmt.Printf("shimau-helper %s (%s/%s)\n", version, runtime.GOOS, runtime.GOARCH)
		return
	}
	// Mac：アクセスの確認（macOS の許可の確認を出す）。インストール後・更新後・拡張機能の「許可する」から、アプリとして開かれる
	if hasArg(os.Args, "--grant") {
		grantAccessMode(hasArg(os.Args, "--quiet"), argValue(os.Args, "--result="), hasArg(os.Args, "--auto"))
		return
	}
	// ダブルクリックで開かれたとき（Brave からの起動ではないとき）はインストーラーとして動く
	if len(embeddedHelper) > 0 || !isNativeMessaging(os.Args) {
		runInstaller()
		return
	}
	cleanupOldHelper()
	a, err := newApp()
	if err != nil {
		log.Fatal(err)
	}
	if err := serve(a, os.Stdin, os.Stdout); err != nil {
		log.Fatal(err)
	}
}

// serve は入力が閉じられるまでメッセージを処理する
func serve(a *app, r io.Reader, w io.Writer) error {
	for {
		msg, err := readMessage(r)
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
		var req request
		var res map[string]any
		if err := json.Unmarshal(msg, &req); err != nil {
			res = errorResponse(errc("BAD_REQUEST", "JSON を読めません: %v", err))
		} else {
			res = a.handle(req)
		}
		if err := writeMessage(w, res); err != nil {
			return err
		}
	}
}

func (a *app) handle(req request) map[string]any {
	var (
		out map[string]any
		err error
	)
	switch req.Cmd {
	case "ping":
		out = map[string]any{"version": version, "os": runtime.GOOS, "arch": runtime.GOARCH}
	case "syncDestinations":
		err = a.syncDestinations(req.Paths)
		out = map[string]any{}
	case "move":
		var p string
		p, err = a.moveTo(req.Src, req.DestDir, req.Sub, req.File)
		out = map[string]any{"path": p, "file": statFile(p)}
	case "listFolders":
		out, err = a.listFolders(req.DestDir, req.Src)
	case "createFolder":
		var name string
		name, err = a.createFolder(req.DestDir, req.Sub)
		out = map[string]any{"name": name}
	case "relocate":
		var p string
		p, err = a.relocate(req.Path, req.DestDir, req.Sub, req.File)
		out = map[string]any{"path": p, "file": statFile(p)}
	case "checkPaths":
		out = map[string]any{"result": checkPaths(req.Paths)}
	case "checkFiles":
		out = map[string]any{"result": checkFiles(req.Paths)}
	case "findMoved":
		var p string
		p, err = a.findMoved(req.Src, req.DestDir, req.Sub, req.File)
		out = map[string]any{"path": p} // 見つからなければ空文字
	case "checkUpdate":
		out, err = a.checkUpdate(req.ExtVersion)
	case "findExtension":
		out = map[string]any{"found": a.knowsExtension(req.ExtVersion)}
	case "pickExtension":
		var p string
		p, err = a.pickExtension(req.ExtVersion)
		out = map[string]any{"path": p} // キャンセル時は空文字
	case "applyUpdate":
		out, err = a.applyUpdate(req.ExtVersion)
	case "listVolumes":
		out = map[string]any{"volumes": listVolumes()}
	case "pickFolder":
		var p string
		p, err = pickFolder(expandHome(req.StartDir), pickDestMsg)
		out = map[string]any{"path": p} // キャンセル時は空文字
	case "openFolder":
		err = openFolder(req.Path, req.Reveal)
		out = map[string]any{}
	case "checkAccess":
		// Mac：ダウンロードフォルダと保存先を開けるか。開けなければ、ヘルパーが自分で macOS の確認を出す
		out = checkAccess()
	case "requestAccess":
		// Mac：ヘルパーをアプリとして開き、macOS の許可の確認を出す（Brave から起動されたヘルパーは確認を出せないため）
		err = requestAccess()
		out = map[string]any{}
	default:
		err = errc("BAD_REQUEST", "不明なコマンド: %q", req.Cmd)
	}
	if err != nil {
		log.Printf("%s: %v", req.Cmd, err)
		res := errorResponse(err)
		// Mac：許可がなくて止められた。ヘルパーが自分をアプリとして開き直して、macOS の確認を出す
		if res["code"] == "NO_ACCESS" && autoRequestAccess() {
			res["grant"] = true
		}
		return res
	}
	if out == nil {
		out = map[string]any{}
	}
	out["ok"] = true
	return out
}

func hasArg(args []string, name string) bool {
	for _, a := range args[1:] {
		if a == name {
			return true
		}
	}
	return false
}

// argValue は "--name=値" の値。なければ空文字
func argValue(args []string, prefix string) string {
	for _, a := range args[1:] {
		if strings.HasPrefix(a, prefix) {
			return a[len(prefix):]
		}
	}
	return ""
}

func errorResponse(err error) map[string]any {
	var ce *codeError
	if errors.As(err, &ce) {
		return map[string]any{"ok": false, "code": ce.Code, "message": ce.Msg}
	}
	return map[string]any{"ok": false, "code": "ERROR", "message": err.Error()}
}

// Native Messaging の形式：4バイト長（ネイティブのバイト順＝対象 OS はすべてリトルエンディアン）＋ UTF-8 JSON
func readMessage(r io.Reader) ([]byte, error) {
	var n uint32
	if err := binary.Read(r, binary.LittleEndian, &n); err != nil {
		if errors.Is(err, io.ErrUnexpectedEOF) {
			return nil, io.EOF
		}
		return nil, err
	}
	if n > maxMessage {
		return nil, fmt.Errorf("メッセージが大きすぎます (%d bytes)", n)
	}
	buf := make([]byte, n)
	if _, err := io.ReadFull(r, buf); err != nil {
		return nil, err
	}
	return buf, nil
}

func writeMessage(w io.Writer, v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	if err := binary.Write(w, binary.LittleEndian, uint32(len(b))); err != nil {
		return err
	}
	_, err = w.Write(b)
	return err
}
