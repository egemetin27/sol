import Cocoa

enum PreferredScreen {
  case frontmost
  case withMouse
}

@objc class PanelManager: NSObject {
  let baseSize = NSSize(width: 700, height: 450)
  public var preferredScreen: PreferredScreen = .frontmost
  private let mainWindow: Panel = Panel(contentRect: .zero)
  private var rootView: NSView?
  private let screenDetector = ScreenDetector()
  private let windowWidthKey = "mainWindowWidth"
  private let windowHeightKey = "mainWindowHeight"
  private let windowMinimumHeightKey = "mainWindowMinimumHeight"
  private var hasManualSize = false
  private var manualWindowSizeActive = false
  private var manualMinimumHeight: CGFloat = 0
  private var liveResizeStartSize: NSSize?

  @objc static public let shared = PanelManager()

  override init() {
    super.init()
    mainWindow.panelManager = self
    mainWindow.minSize = NSSize(width: baseSize.width, height: 0)
    restoreManualSize()
  }

  public func setRootView(_ rootView: NSView) {
    rootView.frame = mainWindow.contentView!.bounds
    rootView.autoresizingMask = [.width, .height]
    mainWindow.contentView!.addSubview(rootView)
    self.rootView = rootView
  }

  @objc func showWindow(target: String? = nil) {
    HotKeyManager.shared.settingsHotKey.isPaused = false

    guard let screen = getPreferredScreen() else {
      return
    }

    let yOffset = screen.visibleFrame.height * 0.3
    let windowSize = mainWindow.frame.size
    let x = screen.visibleFrame.midX - windowSize.width / 2
    let y = screen.visibleFrame.midY - windowSize.height + yOffset
    mainWindow.setFrameOrigin(NSPoint(x: floor(x), y: floor(y)))

    mainWindow.setIsVisible(true)

    mainWindow.makeKeyAndOrderFront(self)

    SolEmitter.sharedInstance.onShow(target: nil)
  }

  @objc func hideWindow() {
    mainWindow.setIsVisible(false)
    SolEmitter.sharedInstance.onHide()
    HotKeyManager.shared.settingsHotKey.isPaused = true
  }

  @objc func resetSize() {
    clearSavedManualSize()
    hasManualSize = false
    manualMinimumHeight = 0
    liveResizeStartSize = nil
    mainWindow.minSize = NSSize(width: baseSize.width, height: 0)

    let origin = CGPoint(x: 0, y: 0)
    let size = baseSize
    let frame = NSRect(origin: origin, size: size)
    mainWindow.setFrame(frame, display: false)
    mainWindow.center()
    rootView?.frame = mainWindow.contentView!.bounds
    sendWindowSizeUpdate()
  }

  @objc func setHeight(_ height: Int) {
    guard !(hasManualSize && manualWindowSizeActive) else { return }

    var finalHeight = height
    if height == 0 {
      finalHeight = Int(baseSize.height)
    }

    let size = NSSize(width: baseSize.width, height: CGFloat(finalHeight))
    // Keep layout updates on the displayed panel's screen. Re-evaluating the
    // cursor here can mix an old X coordinate with another display's Y.
    guard let screen = (mainWindow.isVisible ? mainWindow.screen : nil)
      ?? getPreferredScreen() else { return }

    mainWindow.minSize = NSSize(width: baseSize.width, height: 0)

    let yOffset = screen.visibleFrame.height * 0.3
    let y = screen.visibleFrame.midY - CGFloat(finalHeight) + yOffset

    let frame = NSRect(
      x: mainWindow.frame.minX,
      y: y,
      width: baseSize.width,
      height: CGFloat(finalHeight)
    )
    self.mainWindow.setFrame(frame, display: true)

    self.rootView?.setFrameSize(size)

    self.rootView?.setFrameOrigin(NSPoint(x: 0, y: 0))
  }

  @objc func setManualWindowSizeActive(_ active: Bool) {
    guard manualWindowSizeActive != active else { return }
    manualWindowSizeActive = active

    if active {
      if hasManualSize {
        restoreManualSize()
      } else {
        mainWindow.minSize = NSSize(width: baseSize.width, height: 0)
      }
      return
    }

    mainWindow.minSize = NSSize(width: baseSize.width, height: 0)
    let frame = mainWindow.frame
    guard abs(frame.width - baseSize.width) > 0.5 else { return }
    mainWindow.setFrame(
      NSRect(
        x: frame.minX,
        y: frame.minY,
        width: baseSize.width,
        height: frame.height
      ),
      display: false
    )
  }

  @objc func getMainWindowResizeState() -> NSDictionary {
    // This is read synchronously by JSI from the JavaScript thread. UserDefaults
    // provides the persisted startup state without querying AppKit off-main.
    let defaults = UserDefaults.standard
    let hasSavedSize =
      defaults.object(forKey: windowWidthKey) != nil
      && defaults.object(forKey: windowHeightKey) != nil
      && defaults.object(forKey: windowMinimumHeightKey) != nil
    let width = defaults.object(forKey: windowWidthKey) != nil
      ? defaults.double(forKey: windowWidthKey) : Double(baseSize.width)
    let height = defaults.object(forKey: windowHeightKey) != nil
      ? defaults.double(forKey: windowHeightKey) : Double(baseSize.height)

    return [
      "width": width,
      "height": height,
      "minimumHeight": defaults.double(forKey: windowMinimumHeightKey),
      "isManual": hasSavedSize,
    ] as NSDictionary
  }

  func windowWillStartLiveResize() {
    liveResizeStartSize = mainWindow.frame.size

    if !hasManualSize {
      manualMinimumHeight = mainWindow.frame.height
      mainWindow.minSize = NSSize(
        width: baseSize.width,
        height: manualMinimumHeight
      )
      hasManualSize = true
    }

    sendWindowSizeUpdate()
  }

  func windowDidResize() {
    guard liveResizeStartSize != nil else { return }
    sendWindowSizeUpdate()
  }

  func windowDidEndLiveResize() {
    guard let startSize = liveResizeStartSize else { return }
    liveResizeStartSize = nil

    let currentSize = mainWindow.frame.size
    let didChangeSize =
      abs(currentSize.width - startSize.width) > 0.5
      || abs(currentSize.height - startSize.height) > 0.5

    if didChangeSize {
      hasManualSize = true
      saveManualSize()
    } else if manualMinimumHeight > 0,
      UserDefaults.standard.object(forKey: windowWidthKey) == nil
    {
      // A first resize gesture that did not change the frame should not turn
      // the panel's automatic sizing off.
      hasManualSize = false
      manualMinimumHeight = 0
      mainWindow.minSize = NSSize(width: baseSize.width, height: 0)
    }

    sendWindowSizeUpdate()
  }

  @objc func setRelativeSize(_ proportion: Double) {
    guard let screenSize = NSScreen.main?.frame.size else {
      return
    }

    let origin = CGPoint(x: 0, y: 0)
    let size = CGSize(
      width: screenSize.width * CGFloat(proportion),
      height: screenSize.height * CGFloat(proportion)
    )

    let frame = NSRect(origin: origin, size: size)
    mainWindow.setFrame(frame, display: false)
    mainWindow.center()
  }

  func toggle() {
    if mainWindow.isVisible {
      hideWindow()
    } else {
      showWindow()
    }
  }

  func setPreferredScreen(_ preferredScreen: PreferredScreen) {
    self.preferredScreen = preferredScreen
  }

  func getPreferredScreen() -> NSScreen? {
    return self.preferredScreen == .frontmost
      ? getFrontmostScreen()
      : (getScreenWithMouse() ?? NSScreen.screens.first)
  }

  func getFrontmostScreen() -> NSScreen? {
    // While the panel itself is key/frontmost (e.g. typing in an already-open
    // window), fall back to its own screen instead of re-detecting, since the
    // "frontmost application" at that point is Sol itself.
    if mainWindow.isVisible, mainWindow.isKeyWindow {
      return mainWindow.screen ?? getScreenWithMouse() ?? NSScreen.screens.first
    }

    let usableScreens = screenDetector.detectScreens(
      containing: AccessibilityElement.frontmostWindowRect())
    return usableScreens?.currentScreen ?? getScreenWithMouse() ?? NSScreen.screens.first
  }

  private func restoreManualSize() {
    let defaults = UserDefaults.standard
    let hasWidth = defaults.object(forKey: windowWidthKey) != nil
    let hasHeight = defaults.object(forKey: windowHeightKey) != nil
    let hasMinimumHeight = defaults.object(forKey: windowMinimumHeightKey) != nil
    guard hasWidth && hasHeight && hasMinimumHeight else {
      if hasWidth || hasHeight || hasMinimumHeight {
        clearSavedManualSize()
      }
      return
    }

    let savedMinimumHeight = CGFloat(defaults.double(forKey: windowMinimumHeightKey))
    let savedWidth = CGFloat(defaults.double(forKey: windowWidthKey))
    let savedHeight = CGFloat(defaults.double(forKey: windowHeightKey))
    guard
      savedWidth >= baseSize.width,
      savedHeight > 0,
      savedMinimumHeight > 0
    else {
      clearSavedManualSize()
      return
    }

    let preferredScreen = getPreferredScreen() ?? NSScreen.main ?? NSScreen.screens.first
    let screenSize = preferredScreen?.visibleFrame.size
    let maximumWidth = max(baseSize.width, screenSize?.width ?? savedWidth)
    let maximumHeight = max(1, screenSize?.height ?? savedHeight)
    let minimumHeight = min(savedMinimumHeight, maximumHeight)
    let width = min(savedWidth, maximumWidth)
    let height = min(max(savedHeight, minimumHeight), maximumHeight)

    hasManualSize = true
    manualWindowSizeActive = true
    manualMinimumHeight = minimumHeight
    mainWindow.minSize = NSSize(width: baseSize.width, height: minimumHeight)
    mainWindow.setFrame(
      NSRect(
        origin: mainWindow.frame.origin,
        size: NSSize(width: width, height: height)
      ),
      display: false
    )
    defaults.set(Double(width), forKey: windowWidthKey)
    defaults.set(Double(height), forKey: windowHeightKey)
  }

  private func saveManualSize() {
    let defaults = UserDefaults.standard
    defaults.set(Double(mainWindow.frame.width), forKey: windowWidthKey)
    defaults.set(Double(mainWindow.frame.height), forKey: windowHeightKey)
    defaults.set(Double(manualMinimumHeight), forKey: windowMinimumHeightKey)
  }

  private func clearSavedManualSize() {
    let defaults = UserDefaults.standard
    defaults.removeObject(forKey: windowWidthKey)
    defaults.removeObject(forKey: windowHeightKey)
    defaults.removeObject(forKey: windowMinimumHeightKey)
  }

  private func sendWindowSizeUpdate() {
    let size = rootView?.frame.size ?? mainWindow.frame.size
    SolEmitter.sharedInstance.mainWindowResized(
      width: size.width,
      height: size.height,
      minimumHeight: manualMinimumHeight,
      isManual: hasManualSize
    )
  }

}
