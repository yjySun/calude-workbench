import Foundation
import Speech
import AVFoundation
import AppKit

// 初始化 NSApplication，确保权限弹窗和系统事件循环正常工作
let nsApp = NSApplication.shared
nsApp.setActivationPolicy(.accessory)

let args = CommandLine.arguments

func argValue(_ name: String) -> String? {
  let prefix = "--\(name)="
  for arg in args where arg.hasPrefix(prefix) {
    return String(arg.dropFirst(prefix.count))
  }
  return nil
}

let eventsPath = argValue("events")
let requestedLocale = argValue("locale")

// 打开事件管道（由主进程创建的 FIFO），逐行输出 JSON 事件
var eventFd: Int32 = -1
if let eventsPath = eventsPath {
  eventFd = open(eventsPath, O_WRONLY)
  if eventFd < 0 {
    exit(2)
  }
}

func emit(_ payload: [String: Any]) {
  guard
    let data = try? JSONSerialization.data(withJSONObject: payload),
    let line = String(data: data, encoding: .utf8)
  else { return }
  let bytes = Array((line + "\n").utf8)
  if eventFd >= 0 {
    _ = bytes.withUnsafeBytes { write(eventFd, $0.baseAddress, $0.count) }
  } else {
    FileHandle.standardOutput.write(Data(bytes))
  }
}

func fail(_ message: String) -> Never {
  emit(["type": "error", "error": message])
  exit(1)
}

func canonicalLocale(_ raw: String) -> String {
  let lower = raw.lowercased().replacingOccurrences(of: "_", with: "-")
  if lower.hasPrefix("zh") {
    if lower.contains("hant") || lower.contains("tw") || lower.contains("hk") {
      return "zh-TW"
    }
    return "zh-CN"
  }
  if lower.hasPrefix("en") { return "en-US" }
  if lower.hasPrefix("ja") { return "ja-JP" }
  if lower.hasPrefix("ko") { return "ko-KR" }
  return raw
}

// MARK: - 录音与识别状态

var engine: AVAudioEngine?
var inputNode: AVAudioInputNode?
var audioRequest: SFSpeechAudioBufferRecognitionRequest?
var latestText = ""
var terminalEmitted = false
var stopping = false
var pendingStop = false

func beginStop() {
  if terminalEmitted { return }
  guard let engine = engine, let inputNode = inputNode else {
    // 引擎尚未启动（例如还在等待权限），等启动后再停止
    pendingStop = true
    return
  }
  if stopping { return }
  stopping = true
  inputNode.removeTap(onBus: 0)
  engine.stop()
  audioRequest?.endAudio()
  // 等待最终结果，超时则把最后一次部分结果当作最终结果
  DispatchQueue.main.asyncAfter(deadline: .now() + 4.0) {
    if !terminalEmitted {
      terminalEmitted = true
      emit(["type": "final", "text": latestText])
      exit(0)
    }
  }
}

signal(SIGTERM, SIG_IGN)
let signalSource = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
signalSource.setEventHandler {
  beginStop()
}
signalSource.resume()

let pid = Int(ProcessInfo.processInfo.processIdentifier)
emit(["type": "starting", "pid": pid])

// MARK: - 权限

func requestSpeechAuth() -> SFSpeechRecognizerAuthorizationStatus {
  var status: SFSpeechRecognizerAuthorizationStatus = .notDetermined
  var done = false
  SFSpeechRecognizer.requestAuthorization { result in
    status = result
    done = true
  }
  let deadline = Date().addingTimeInterval(120)
  while !done && Date() < deadline {
    RunLoop.current.run(until: Date().addingTimeInterval(0.05))
  }
  return status
}

func requestMicAuth() -> Bool {
  switch AVCaptureDevice.authorizationStatus(for: .audio) {
  case .authorized:
    return true
  case .denied, .restricted:
    return false
  default:
    var granted = false
    var done = false
    AVCaptureDevice.requestAccess(for: .audio) { ok in
      granted = ok
      done = true
    }
    let deadline = Date().addingTimeInterval(120)
    while !done && Date() < deadline {
      RunLoop.current.run(until: Date().addingTimeInterval(0.05))
    }
    return done && granted
  }
}

switch requestSpeechAuth() {
case .authorized:
  break
case .denied:
  fail("语音识别权限被拒绝，请在 系统设置 > 隐私与安全性 > 语音识别 中允许 Claude Workbench")
case .restricted:
  fail("当前系统限制了语音识别功能")
case .notDetermined:
  fail("未获得语音识别授权")
@unknown default:
  fail("未知的语音识别授权状态")
}

if !requestMicAuth() {
  fail("麦克风权限被拒绝，请在 系统设置 > 隐私与安全性 > 麦克风 中允许 Claude Workbench")
}

// MARK: - 启动识别

let localeId = canonicalLocale(requestedLocale ?? (Locale.preferredLanguages.first ?? "zh-CN"))
guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: localeId)) else {
  fail("当前语言（\(localeId)）不支持语音识别")
}
var available = false
for _ in 0..<40 {
  if recognizer.isAvailable {
    available = true
    break
  }
  RunLoop.current.run(until: Date().addingTimeInterval(0.05))
}
if !available {
  fail("语音识别服务暂不可用，请检查网络后重试")
}

let request = SFSpeechAudioBufferRecognitionRequest()
request.shouldReportPartialResults = true
request.taskHint = .dictation
if #available(macOS 13.0, *) {
  request.addsPunctuation = true
}
audioRequest = request

let audioEngine = AVAudioEngine()
let input = audioEngine.inputNode
let format = input.outputFormat(forBus: 0)
guard format.sampleRate > 0 && format.channelCount > 0 else {
  fail("未检测到可用的麦克风输入设备")
}
input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
  request.append(buffer)
}
engine = audioEngine
inputNode = input
audioEngine.prepare()
do {
  try audioEngine.start()
} catch {
  fail("无法启动麦克风录音：\(error.localizedDescription)")
}

var recognitionTask: SFSpeechRecognitionTask?
recognitionTask = recognizer.recognitionTask(with: request) { result, error in
  if terminalEmitted { return }
  if let result = result {
    let text = result.bestTranscription.formattedString
    latestText = text
    if result.isFinal {
      terminalEmitted = true
      emit(["type": "final", "text": text])
      exit(0)
    } else {
      emit(["type": "partial", "text": text])
    }
    return
  }
  if let error = error {
    terminalEmitted = true
    if stopping {
      emit(["type": "final", "text": latestText])
      exit(0)
    } else {
      emit(["type": "error", "error": error.localizedDescription])
      exit(1)
    }
  }
}

emit(["type": "ready", "pid": pid])
if pendingStop {
  beginStop()
}

// 最长录音 120 秒，自动结束
DispatchQueue.main.asyncAfter(deadline: .now() + 120) {
  beginStop()
}

RunLoop.main.run()
