# SP-005: オーディオマスター固定

## 概要

選択タイルの音声を優先し、他タイルを自動ミュート/減衰する「オーディオマスター」機能の堅牢化。
既存のAudio Focus + Audio Mode（solo/ducking）システムは機能するが、状態遷移時に一貫性が崩れる問題を修正する。

## 現状の問題

| # | 問題 | 発生箇所 | 影響 |
|---|------|----------|------|
| 1 | sync回復がaudio focusを破壊 | sync.js:180,200 | mute-continueで一律mute→回復後にfocus状態が復元されない |
| 2 | 遅延ロードタイルがfocusを無視 | player.js:72-91 | iframe load後にaudio mode/focusが適用されない |
| 3 | タイル削除でfocusが残存 | player.js:599-621 | マスター削除後もaudioFocusVideoIdが古い値 |

## 変更内容

### 1. player.js: タイル読み込み完了コールバック追加

`_loadTileIframe()` のiframe loadイベント内で `_deps.onTileIframeLoaded(videoEntry)` を呼び出す。
main.js側でこのコールバックを受けて `applyAudioFocus()` を実行。

### 2. player.js: タイル削除時のaudio focus cleanup

`removeVideo()` 内で、削除対象が `state.audioFocusTileId` と一致する場合、
`_deps.clearAudioFocus()` を呼び出す。

### 3. sync.js: 回復後のaudio focus復元

`reconcileGroup()` のrejoinQueue処理後、回復したプレーヤーがある場合に
コールバック `_onRecovery()` を呼び出し、main.jsが `applyAudioFocus()` を実行する。
sync.jsに `setSyncCallbacks({ onRecovery })` 関数を追加。

### 4. main.js: コールバック登録と実装

- `onTileIframeLoaded`: 該当タイルにaudio focus状態を適用
- `clearAudioFocus`: `setAudioFocus(null)` でクリーンアップ
- `onRecovery`: `applyAudioFocus()` で全タイルの音声状態を再適用

## 完了条件

- [ ] solo/duckingモードでマスター設定→バッファリング発生→回復後にマスターの音声状態が維持される
- [ ] 遅延ロードされたタイルが、現在のaudio mode/focusに従って音声状態が設定される
- [ ] マスタータイル削除後に `state.audioFocusTileId` が `null` になる
- [ ] normalモードでは既存動作に変更なし
- [ ] lint通過

## 全体ミュートとの関係（2026-12-30）

全体ミュートは音声モードの上に重ねる状態（`state.allMuted`）で、マスターと音量を変えない。ミュート中に追加・回復したタイルも無音のままで、解除すると元のマスターに戻る。音量を上げる操作とマスターを選ぶ操作はミュートを解除する。音声モードが「通常」でマスターを選んだときは、ソロへの切り替えを通知で案内する。

## タイルの識別と保存

音声マスターは動画IDではなく `tileId` で識別・保存する。同じ動画IDのタイルが複数あっても選択タイルだけに適用し、キュー切替後も同じタイルを維持する。旧 `audioFocusVideoId` だけがある場合は保存順の最初の一致タイルに移行する。選択タイルの削除で解除する。
