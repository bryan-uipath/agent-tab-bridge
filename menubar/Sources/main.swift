import Cocoa
import ServiceManagement

// A menu bar app for Agent Tab Bridge. It manages the local Node bridge as a
// child process, shows whether it's running and how many tabs are bridged,
// lists those tabs, and toggles launch-at-login. Repo and node paths are baked
// into Info.plist by build.sh (GUI apps don't inherit the shell PATH).

let controller = AppController()
NSApplication.shared.delegate = controller
NSApplication.shared.setActivationPolicy(.accessory)
NSApplication.shared.run()

final class AppController: NSObject, NSApplicationDelegate, NSMenuDelegate {
  private var statusItem: NSStatusItem!
  private var serverProcess: Process?
  private var running = false
  private var tabs: [(title: String, url: String)] = []
  private var pollTimer: Timer?

  private let repoPath = info("ATBRepoPath") ?? ""
  private let nodePath = info("ATBNodePath") ?? "/usr/bin/node"
  private let port: Int
  private let token: String

  override init() {
    let config = AppController.loadConfig(repoPath: info("ATBRepoPath") ?? "")
    port = config.port
    token = config.token
    super.init()
  }

  // MARK: - Lifecycle

  func applicationDidFinishLaunching(_ notification: Notification) {
    statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    let menu = NSMenu()
    menu.delegate = self
    statusItem.menu = menu
    render()

    startBridge()
    pollTimer = Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { [weak self] _ in
      self?.poll()
    }
    poll()
  }

  func applicationWillTerminate(_ notification: Notification) {
    stopBridge()
  }

  // MARK: - Menu

  func menuNeedsUpdate(_ menu: NSMenu) {
    menu.removeAllItems()

    let tabWord = tabs.count == 1 ? "tab" : "tabs"
    let header = NSMenuItem(
      title: running ? "● Running · \(tabs.count) \(tabWord) bridged" : "○ Stopped",
      action: nil, keyEquivalent: "")
    header.isEnabled = false
    menu.addItem(header)
    menu.addItem(.separator())

    let toggle = NSMenuItem(
      title: running ? "Stop bridge" : "Start bridge",
      action: #selector(toggleBridge), keyEquivalent: "")
    toggle.target = self
    menu.addItem(toggle)
    menu.addItem(.separator())

    if tabs.isEmpty {
      let empty = NSMenuItem(
        title: running ? "No tabs enabled" : "Bridge not running",
        action: nil, keyEquivalent: "")
      empty.isEnabled = false
      menu.addItem(empty)
    } else {
      for tab in tabs {
        let item = NSMenuItem(title: tab.title.isEmpty ? tab.url : tab.title, action: nil, keyEquivalent: "")
        item.toolTip = tab.url
        item.isEnabled = false
        menu.addItem(item)
      }
    }
    menu.addItem(.separator())

    let login = NSMenuItem(title: "Launch at login", action: #selector(toggleLogin), keyEquivalent: "")
    login.target = self
    login.state = SMAppService.mainApp.status == .enabled ? .on : .off
    menu.addItem(login)
    menu.addItem(.separator())

    menu.addItem(NSMenuItem(title: "Quit", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q"))
  }

  private func render() {
    guard let button = statusItem.button else { return }
    let text = running ? "● \(tabs.count)" : "○"
    let color: NSColor = running ? .systemGreen : .secondaryLabelColor
    button.attributedTitle = NSAttributedString(
      string: text, attributes: [.foregroundColor: color, .font: NSFont.systemFont(ofSize: 13)])
  }

  // MARK: - Actions

  @objc private func toggleBridge() {
    if running { stopBridge() } else { startBridge() }
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { [weak self] in self?.poll() }
  }

  @objc private func toggleLogin() {
    do {
      if SMAppService.mainApp.status == .enabled {
        try SMAppService.mainApp.unregister()
      } else {
        try SMAppService.mainApp.register()
      }
    } catch {
      NSLog("Agent Tab Bridge: login toggle failed: \(error)")
    }
  }

  // MARK: - Bridge process

  // Only spawn if nothing is already serving the port (e.g. a CLI-started
  // bridge), so we never fight over the port.
  private func startBridge() {
    request("/health") { [weak self] ok, _ in
      guard let self, !ok else { return }
      DispatchQueue.main.async { self.spawnServer() }
    }
  }

  private func spawnServer() {
    guard serverProcess?.isRunning != true else { return }

    let process = Process()
    process.executableURL = URL(fileURLWithPath: nodePath)
    process.arguments = [(repoPath as NSString).appendingPathComponent("bridge/server.js")]
    process.currentDirectoryURL = URL(fileURLWithPath: repoPath)

    if let log = logHandle() {
      process.standardOutput = log
      process.standardError = log
    }
    process.terminationHandler = { [weak self] _ in
      self?.serverProcess = nil
    }

    do {
      try process.run()
      serverProcess = process
    } catch {
      NSLog("Agent Tab Bridge: failed to start bridge: \(error)")
    }
  }

  private func stopBridge() {
    serverProcess?.terminate()
    serverProcess = nil
  }

  // MARK: - Polling

  private func poll() {
    request("/health") { [weak self] ok, _ in
      guard let self else { return }
      if !ok {
        self.running = false
        self.tabs = []
        DispatchQueue.main.async { self.render() }
        return
      }
      self.request("/api/clients") { ok2, json in
        self.running = true
        if ok2, let clients = json?["clients"] as? [[String: Any]] {
          self.tabs = clients.compactMap { client in
            guard let url = client["url"] as? String else { return nil }
            return (title: (client["title"] as? String) ?? "", url: url)
          }
        }
        DispatchQueue.main.async { self.render() }
      }
    }
  }

  private func request(_ path: String, done: @escaping (Bool, [String: Any]?) -> Void) {
    guard let url = URL(string: "http://127.0.0.1:\(port)\(path)") else { done(false, nil); return }
    var req = URLRequest(url: url, timeoutInterval: 1.5)
    if !token.isEmpty { req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }

    URLSession.shared.dataTask(with: req) { data, response, _ in
      let code = (response as? HTTPURLResponse)?.statusCode ?? 0
      let json = data.flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any]
      done(code == 200, json)
    }.resume()
  }

  // MARK: - Helpers

  private func logHandle() -> FileHandle? {
    let path = FileManager.default.homeDirectoryForCurrentUser
      .appendingPathComponent("Library/Logs/AgentTabBridge.log")
    if !FileManager.default.fileExists(atPath: path.path) {
      FileManager.default.createFile(atPath: path.path, contents: nil)
    }
    return try? FileHandle(forWritingTo: path)
  }

  private static func loadConfig(repoPath: String) -> (port: Int, token: String) {
    for name in ["config.json", "config.example.json"] {
      let path = (repoPath as NSString).appendingPathComponent(name)
      guard let data = FileManager.default.contents(atPath: path),
            let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
      else { continue }
      return (object["port"] as? Int ?? 3107, object["token"] as? String ?? "")
    }
    return (3107, "")
  }
}

private func info(_ key: String) -> String? {
  Bundle.main.object(forInfoDictionaryKey: key) as? String
}
