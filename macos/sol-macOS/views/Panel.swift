import Foundation

let appDelegate = NSApp.delegate as? AppDelegate

final class Panel: NSPanel, NSWindowDelegate {
  weak var panelManager: PanelManager?

  init(contentRect: NSRect) {
    super.init(
      contentRect: contentRect,
      styleMask: [.titled, .fullSizeContentView, .nonactivatingPanel, .resizable],
      backing: .buffered,
      defer: false
    )

    self.hasShadow = true
    self.level = .floating
    self.collectionBehavior.insert(.fullScreenAuxiliary)
    self.collectionBehavior.insert(.canJoinAllSpaces)
    self.titleVisibility = .hidden
    self.titlebarAppearsTransparent = true
    self.isMovableByWindowBackground = true
    self.isReleasedWhenClosed = false
    self.isOpaque = false
    self.delegate = self
    self.backgroundColor = NSColor.windowBackgroundColor.withAlphaComponent(0.2)

    for button in [NSWindow.ButtonType.closeButton, .miniaturizeButton, .zoomButton] {
      standardWindowButton(button)?.isHidden = true
    }

    let effectView = NSVisualEffectView(
      frame: .zero
    )
    effectView.autoresizingMask = [.width, .height]
    effectView.material = .headerView
    effectView.blendingMode = .behindWindow
    effectView.state = .active

    self.contentView = effectView
    self.contentView!.wantsLayer = true
  }

  override var canBecomeKey: Bool {
    return true
  }

  override var canBecomeMain: Bool {
    return true
  }

  func windowDidResignKey(_ notification: Notification) {
    DispatchQueue.main.async {
      PanelManager.shared.hideWindow()
    }
  }

  func windowWillStartLiveResize(_ notification: Notification) {
    panelManager?.windowWillStartLiveResize()
  }

  func windowDidResize(_ notification: Notification) {
    panelManager?.windowDidResize()
  }

  func windowDidEndLiveResize(_ notification: Notification) {
    panelManager?.windowDidEndLiveResize()
  }
}
