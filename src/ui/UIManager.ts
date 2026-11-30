import { confirmDialog } from './views/ConfirmDialog';
import { PUSH_STATUS_LABEL } from '../services/PushNotificationService';
import type { AppContext } from '../app';
import { isTerminal } from '../calls/CallStateMachine';
import type { SavedCall } from '../calls/CallManager';
import type { NetworkQuality } from '../types/state';
import { backStack } from './BackStack';
import { isNative, native } from '../native/native';
import { isDndActive } from '../services/SettingsService';
import { colorFor, h, initials, nodes } from './dom';
import { icons, logo } from './icons';
import { CallView } from './views/CallView';
import { DiagnosticsPanel } from './views/DiagnosticsPanel';
import { cycleTheme, themeIcon, themeLabel } from './theme';
import { openAddParticipants, openGoLive, openStartInvite, settingsHooks, openIncomingCall, openInstallHelp, openLiveInvite, openManageAudience, openOfflineCallDialog, openSettings } from './views/Dialogs';
import { ConversationDrawer } from './views/ConversationDrawer';
import type { Modal } from './views/Modal';
import { Sidebar } from './views/Sidebar';
import { Toasts } from './views/Toasts';
import { renderEnableNotificationsCard } from './views/NotificationSettings';

type MobileView = 'people' | 'live' | 'call' | 'contacts';

export interface UIManagerOptions {
  onLeaveRoom: () => void;
  onLogout: () => void;
  /** Called when the stage transitions to the contacts view (ContactsScreen becomes visible). */
  onStageShow?: () => void;
  /** Called when the user taps the People nav button; if set, navigates to ContactsScreen instead of the sidebar. */
  onPeopleNav?: () => void;
}

/**
 * Renders application state. Holds DOM state only – call/peer/signaling state lives in the
 * services and is read on every render.
 */
export class UIManager {
  private root: HTMLElement;
  private sidebar: Sidebar;
  private stage = h('main', { class: 'stage', id: 'stage' });
  private idle: HTMLElement;
  private callView: CallView | null = null;
  private diagnostics: DiagnosticsPanel;
  private toasts = new Toasts();
  private sigPill = h('span', { class: 'pill', title: 'Signaling (Socket.IO)' });
  private netPill = h('span', { class: 'pill', title: 'Network' });
  private pushPill = h('button', { class: 'pill pill-btn', type: 'button', onclick: () => openSettings(this.app, 'device') });
  private banner = h('div', { class: 'banner', hidden: true });
  private nav: HTMLElement;
  private incoming: Modal | null = null;
  private diagOpen = false;
  private view: MobileView = 'people';
  private lastCallId: string | null = null;
  private worstQuality: NetworkQuality = 'unknown';
  private rejoin: SavedCall | null = null;
  /** Top bar: my profile (opens Settings) and the ⋮ menu (room, install, leave). */
  private profile = h('button', { class: 'me', type: 'button', title: 'Profile & settings' });
  private topMenu = h('div', { class: 'more-menu top-menu', role: 'menu', hidden: true });
  private topMenuBtn = h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'More', title: 'More', 'aria-haspopup': 'menu', 'aria-expanded': 'false', html: icons.more });
  private drawer!: ConversationDrawer;
  /** History entries owned by this view (see BackStack). */
  private viewBack: (() => void) | null = null;
  private diagBack: (() => void) | null = null;
  private menuBack: (() => void) | null = null;
  private callGuard: (() => void) | null = null;
  /** Bottom of the Back stack: Back with nothing open asks before leaving the app. */
  private exitGuard: (() => void) | null = null;
  private exiting = false;
  /** Set right before an intentional reload (update) so the in-call unload prompt is skipped. */
  private allowUnload = false;
  private readonly mobile = matchMedia('(max-width: 767px)');

  constructor(
    private readonly app: AppContext,
    mount: HTMLElement,
    private readonly opts: UIManagerOptions,
  ) {
    this.sidebar = new Sidebar(app, {
      onOpenContact: (id) => this.openConversation(id),
      onCall: (id, media) => this.callUser(id, media),
      onGroupCall: (ids, media) => this.startGroupCall(ids, media),
      onPane: (pane) => this.sidebar.setPane(pane), // desktop tabs (mobile: bottom navigation)
      onGoLive: () => (this.app.calls.inCall ? this.toasts.show('info', 'You are already in a call') : openGoLive(this.app)),
      onNewInvite: () => this.newInvite(),
      onEndInvite: () => void this.endInvite(),
    });
    settingsHooks.openDiagnostics = () => this.toggleDiagnostics(true);
    this.drawer = new ConversationDrawer(app, (id, media) => this.callUser(id, media));
    this.diagnostics = new DiagnosticsPanel(app, () => this.toggleDiagnostics(false));
    this.idle = this.renderIdle();
    this.nav = h(
      'nav',
      { class: 'bottom-nav', 'aria-label': 'Sections' },
      this.navBtn('people', 'People', icons.users, () => {
        if (this.viewBack) { this.viewBack(); this.viewBack = null; }
        if (this.opts.onPeopleNav) this.opts.onPeopleNav();
        else this.setView('people');
      }),
      this.navBtn('live', 'Live', icons.live),
      this.navBtn('call', 'Call', icons.phone),
    );
    this.root = h(
      'div',
      { class: 'app' },
      h(
        'header',
        { class: 'topbar' },
        this.profile,
        h('div', { class: 'pills' }, this.pushPill, this.sigPill, this.netPill),
        h('div', { class: 'top-menu-wrap' }, this.topMenuBtn, this.topMenu),
      ),
      this.banner,
      h('div', { class: 'layout' }, this.sidebar.el, this.stage, this.diagnostics.el),
      this.nav,
      this.drawer.el,
      this.toasts.el,
    );
    mount.replaceChildren(this.root);
    this.stage.append(this.idle);
    this.diagnostics.el.hidden = true;
    this.wire();
    this.rejoin = app.calls.rejoinOffer;
    this.renderAll();
    // Process any call state that was already set before UIManager was created
    // (e.g. incoming call that triggered the switch from ContactsScreen to UIManager).
    this.onCallState();
  }

  private newInvite(): void {
    const own = this.app.invites.hostedInvite;
    if (own) {
      if (!this.app.calls.inCall) void this.app.invites.join(own.inviteId);
      else this.toasts.show('info', 'Your invite is already open');
      return;
    }
    if (this.app.calls.inCall) this.toasts.show('info', 'You are already in a call');
    else openStartInvite(this.app);
  }

  async endInvite(): Promise<void> {
    if (!this.app.invites.hostedInvite) return;
    const ok = await confirmDialog({ title: 'End invite?', message: 'The call ends for everyone and nobody can join anymore.', confirmLabel: 'End invite', danger: true, icon: icons.hangup });
    if (ok) this.app.invites.endInvite();
  }

  /** Public toast (used for cross-room call offers etc.). */
  toast(level: 'info' | 'warn' | 'error', text: string, action?: { label: string; run: () => void }): void {
    this.toasts.show(level, text, 6000, action);
  }

  /**
   * Call button: online → normal WebRTC call; offline/unknown → explanation dialog (never a blind
   * WebRTC attempt, never a disabled button).
   */
  callUser(userId: string, media: 'audio' | 'video'): void {
    const c = this.app.calls.state;
    if (c?.kind === 'live' && c.role === 'broadcaster' && this.app.live.state?.streamId) {
      void this.callIntoStream(userId);
      return;
    }
    if (this.app.calls.inCall) {
      this.toasts.show('info', 'You are already in a call');
      return;
    }
    if (this.app.presence.status(userId) === 'online') void this.app.calls.startDirectCall(userId, media);
    else openOfflineCallDialog(this.app, userId, media, () => this.openConversation(userId));
  }

  /** Group call with contacts picked in the list (multi-select or a group entry in call history). */
  private startGroupCall(userIds: string[], media: 'audio' | 'video'): void {
    if (this.app.calls.inCall) {
      this.toasts.show('info', 'You are already in a call');
      return;
    }
    if (userIds.length === 1) return this.callUser(userIds[0]!, media);
    void this.app.groups.create(userIds, media, '');
  }

  /** Streamer calls someone into the running live stream (ringing if online, targeted push if not). */
  private async callIntoStream(userId: string): Promise<void> {
    const name = this.app.presence.nameOf(userId);
    const r = await this.app.live.callViewer(userId);
    if (r === 'watching') this.toasts.show('info', `${name} is already watching`);
    else if (r === 'ringing') this.toasts.show('info', `Calling ${name} into the stream…`);
    else if (r === 'push') this.toasts.show('info', `${name} is offline – sent a call notification`);
    else if (r === 'waiting') this.toasts.show('info', `${name} is offline – they'll be rung when they come online`);
  }

  /** Open the 1:1 conversation (optionally highlighting a message from a notification). */
  openConversation(userId: string, highlightMessageId?: string): void {
    this.drawer.open(userId, highlightMessageId);
  }

  private install(): void {
    if (this.app.pwa.installState === 'available') void this.app.pwa.promptInstall();
    else openInstallHelp(this.app);
  }

  /** Re-mount after returning from the room screen. */
  attach(mount: HTMLElement): void {
    mount.replaceChildren(this.root);
    this.rejoin = this.app.calls.rejoinOffer;
    this.setView('people');
    this.renderAll();
    this.onCallState();
  }

  /** Mount a contacts screen element into the stage and switch to the contacts view. */
  showContacts(el: HTMLElement): void {
    this.stage.replaceChildren(el);
    this.setView('contacts');
  }

  /** Leave the contacts view (called when a call starts). */
  hideContacts(): void {
    this.stage.replaceChildren(this.idle);
    this.setView('people');
  }

  /** Header identity: avatar with a presence dot and my name. */
  private renderProfile(): void {
    const { identity, signaling, rooms } = this.app;
    const sig = signaling.status;
    const dnd = sig === 'connected' && isDndActive(this.app.settings.get());
    const state = dnd ? 'dnd' : sig === 'connected' ? 'online' : sig === 'unavailable' ? 'offline' : 'connecting';
    const stateText = state === 'dnd' ? 'Do not disturb' : state === 'online' ? 'Online' : state === 'offline' ? 'Offline' : 'Connecting';
    const room = rooms.current?.roomName;
    this.profile.setAttribute('aria-label', `${identity.displayName}, ${stateText}${room ? `, room ${room}` : ''} – profile and settings`);
    this.profile.onclick = () => openSettings(this.app, 'device');
    this.profile.classList.toggle('alert-dot', native.missingPermissions > 0);
    this.profile.replaceChildren(
      h(
        'span',
        { class: 'me-avatar' },
        h('span', { class: 'avatar', style: `--avatar:${colorFor(identity.deviceId)}` }, initials(identity.displayName)),
        h('span', { class: `presence-dot ${state}`, title: stateText }),
      ),
      h('span', { class: 'me-text' }, h('strong', {}, identity.displayName)), // room name lives in the ⋮ menu
    );
  }

  private setTopMenu(open: boolean, viaBack = false): void {
    if (this.topMenu.hidden === !open) return;
    this.topMenu.hidden = !open;
    document.body.classList.toggle('menu-open', open);
    if (open) this.menuBack = backStack.push(() => this.setTopMenu(false, true));
    else {
      if (!viaBack) this.menuBack?.();
      this.menuBack = null;
    }
    this.topMenuBtn.classList.toggle('alert-dot', native.missingPermissions > 0);
    this.topMenuBtn.setAttribute('aria-expanded', String(open));
    if (open) {
      this.renderTopMenu();
      (this.topMenu.querySelector('button') as HTMLElement | null)?.focus();
    }
  }

  private renderTopMenu(): void {
    const room = this.app.rooms.current;
    const inst = this.app.pwa.installState;
    const item = (icon: string, label: string, run: () => void, cls = '') =>
      h('button', { class: `menu-item ${cls}`.trim(), role: 'menuitem', type: 'button', onclick: () => (this.setTopMenu(false), run()) }, h('span', { html: icon }), label);
    this.topMenu.replaceChildren(
      ...nodes(
        room ? item(icons.userPlus, 'Start invite', () => this.newInvite()) : null,
        room ? item(icons.live, 'Go live', () => (this.app.calls.inCall ? this.toasts.show('info', 'You are already in a call') : openGoLive(this.app))) : null,
        item(icons.bellOff, isDndActive(this.app.settings.get()) ? 'DND on' : 'DND', () => this.app.settings.update({ dnd: !this.app.settings.get().dnd }), this.app.settings.get().dnd ? 'on' : ''),
        item(themeIcon, themeLabel(), () => cycleTheme()),
        item(icons.settings, 'Settings', () => openSettings(this.app, native.missingPermissions > 0 ? 'device' : undefined), native.missingPermissions > 0 ? 'alert-dot' : ''),
        inst === 'available' || inst === 'ios-manual' ? item(icons.download, 'Install app', () => this.install()) : null,
        item(
          icons.exit,
          'Logout',
          async () => {
            if (this.app.calls.inCall && !(await confirmDialog({ title: 'Logout?', message: 'This ends your current call.', confirmLabel: 'Logout', danger: true }))) return;
            this.opts.onLogout();
          },
          'danger',
        ),
      ),
    );
  }

  private wire(): void {
    const { app } = this;
    this.armExitGuard();
    // Android: after a restart there may be no history entry yet (it is only armed by a tap) → Back still asks.
    native.onRootBack = () => {
      if (this.callGuard) {
        this.toasts.show('info', 'Hang up to leave the call');
        return true;
      }
      this.pressBackToExit();
      return true;
    };
    // Closing / reloading the tab mid-call would drop the call. Browsers only allow their own
    // generic "Leave site?" prompt here (a page cannot style it), so ask only during a call.
    window.addEventListener('beforeunload', (e) => {
      if (!this.allowUnload && !this.exiting && app.calls.inCall) {
        e.preventDefault();
        e.returnValue = '';
      }
    });
    this.topMenuBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.setTopMenu(this.topMenu.hidden);
    });
    document.addEventListener('click', (e) => {
      if (!this.topMenu.hidden && !this.topMenu.contains(e.target as Node)) this.setTopMenu(false);
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !this.topMenu.hidden) {
        this.setTopMenu(false);
        this.topMenuBtn.focus();
      }
    });
    app.pwa.events.on('install', () => !this.topMenu.hidden && this.renderTopMenu());
    app.rooms.events.on('change', (room) => {
      this.renderTopMenu();
      this.renderProfile();
      if (!room) this.drawer.close();
    });
    app.dms.events.on('change', () => this.sidebar.renderUsers());
    app.history.events.on('change', () => this.syncCallBadge());
    app.notifications.events.on('missed', (m) =>
      this.toasts.show('warn', `Missed ${m.media === 'video' ? 'video ' : ''}call from ${m.callerName}`, 10000, { label: 'Call back', run: () => this.callUser(m.callerId, m.media === 'video' ? 'video' : 'audio') }),
    );
    app.dms.events.on('incoming', (m) => {
      if (this.drawer.openPeer === m.senderId && document.visibilityState === 'visible') return;
      if (app.dms.isMuted(m.senderId)) return; // muted contact: no alert, still counted as unread
      const room = app.rooms.current;
      void app.notifications.showDirectMessage({ messageId: m.messageId, senderId: m.senderId, senderName: m.senderName, text: m.text, roomId: m.roomId, roomName: room?.roomName ?? '' });
      this.toasts.show('info', `${m.senderName}: ${m.text.slice(0, 80)}`, 6000, { label: 'Open', run: () => this.openConversation(m.senderId, m.messageId) });
    });
    app.pwa.events.on('install', () => {
      this.sidebar.render();
      this.renderIdleHints();
    });
    app.pwa.events.on('updateReady', () => this.renderBanner());
    // Toasts live in the top layer of whatever is fullscreen (the call view), else in the app.
    document.addEventListener('fullscreenchange', () => {
      const host = document.fullscreenElement ?? this.root;
      if (this.toasts.el.parentElement !== host) host.append(this.toasts.el);
    });
    // Mobile keyboards shrink the *visual* viewport; size the app to it so the chat input is
    // never covered (iOS Safari does not resize the layout viewport).
    const vv = window.visualViewport;
    if (vv && matchMedia('(pointer: coarse)').matches) {
      const apply = () => document.documentElement.style.setProperty('--app-height', `${Math.round(vv.height)}px`);
      vv.addEventListener('resize', apply);
      apply();
    }
    app.signaling.events.on('status', () => this.renderAll());
    app.presence.events.on('change', () => {
      this.sidebar.renderUsers();
      this.sidebar.refreshCalls();
    });
    app.live.events.on('streams', () => this.sidebar.renderStreams());
    app.invites.events.on('change', () => this.sidebar.renderStreams());
    app.invites.events.on('new', (inv) => {
      const busy = app.calls.inCall;
      this.toasts.show(
        'info',
        `${inv.hostName} invited you to “${inv.title}”${busy ? ' – join from Live when you are free' : ''}`,
        10_000,
        busy ? undefined : { label: 'Join', run: () => void app.invites.join(inv.inviteId) },
      );
    });
    app.invites.events.on('hostLeft', () => {
      this.toasts.show('info', 'You left the call – your invite is still open', 8000, { label: 'End invite', run: () => void this.endInvite() });
    });
    app.live.events.on('invite', (invite) => {
      if (app.calls.inCall) {
        this.toasts.show('info', `${invite.hostName} ${invite.ring ? 'is calling you into' : 'added you to'} the live stream “${invite.title}” – find it under Live when you're free`);
        return;
      }
      openLiveInvite(app, invite);
      // Tab hidden/unfocused: also a system notification (NotificationService skips it when focused).
      if (invite.ring) {
        const room = app.rooms.current;
        void app.notifications.showIncomingCall({ callId: invite.streamId, callerId: invite.hostId, callerName: invite.hostName, media: 'video', callKind: 'live', groupName: invite.title, roomId: room?.roomId, roomName: room?.roomName });
      }
    });
    app.network.events.on('change', ({ reason }) => {
      if (reason === 'offline') this.toasts.show('warn', 'You are offline – calls will recover when the network returns');
      else if (reason === 'online') this.toasts.show('info', 'Back online – re-establishing connections');
      this.renderPills();
    });
    app.calls.events.on('state', (st) => {
      this.onCallState();
      // A failed call on Android 17+ is most often the local-network switch being off – say so, and how to fix it.
      if (st?.status === 'failed' && isNative) {
        void native.localNetworkAllowed().then((ok) => {
          if (!ok) this.toasts.show('error', 'Calls can’t reach other phones: allow Local network for MeshCall in Settings → Device.');
        });
      }
    });
    app.calls.events.on('toast', ({ level, text }) => this.toasts.show(level, text));
    app.calls.events.on('stats', ({ report, usage }) => {
      this.worstQuality = [...report.peers.values()].reduce<NetworkQuality>((w, p) => {
        const rank: NetworkQuality[] = ['unknown', 'excellent', 'good', 'poor', 'critical'];
        return rank.indexOf(p.quality) > rank.indexOf(w) ? p.quality : w;
      }, 'unknown');
      this.renderPills();
      this.callView?.onStats(report, usage);
      if (this.diagOpen) this.diagnostics.onStats(report, usage);
    });
    app.calls.events.on('rejoinAvailable', (saved) => {
      this.rejoin = saved;
      this.renderBanner();
    });
    app.media.events.on('state', () => this.callView?.render());
    native.events.on('perms', () => {
      this.renderProfile();
      this.topMenuBtn.classList.toggle('alert-dot', native.missingPermissions > 0);
      if (!this.topMenu.hidden) this.renderTopMenu();
    });
    app.settings.events.on('change', () => {
      this.callView?.render();
      this.renderProfile();
    });
    app.push.events.on('status', () => {
      this.renderIdleHints();
      this.renderPills();
    });
  }

  // ── call lifecycle ───────────────────────────────────────────────────────

  private onCallState(): void {
    const c = this.app.calls.state;
    // First, so the guard sits BELOW the Call view's history entry (Back: call → people → guard).
    this.guardCall(!!c && !isTerminal(c.status));
    const incomingRinging = !!c && c.status === 'ringing' && c.direction === 'incoming';
    if (incomingRinging && !this.incoming) {
      this.incoming = openIncomingCall(this.app, c);
      this.incoming.onClose = () => (this.incoming = null);
    } else if (!incomingRinging && this.incoming) {
      this.incoming.close();
      this.incoming = null;
    }

    const showCall = !!c && !incomingRinging;
    if (showCall && !this.callView) {
      this.callView = new CallView(this.app, {
        onInvite: () => openAddParticipants(this.app),
        onManageAudience: () => openManageAudience(this.app),
        onEndInvite: () => void this.endInvite(),
        onCallViewer: (id) => this.callUser(id, 'audio'),
        onToggleDiagnostics: () => this.toggleDiagnostics(),
        onCallSettings: () => openSettings(this.app, 'call', { callOnly: true }),
        onBack: () => this.setView('people'),
        onToast: (level, text, action) => this.toasts.show(level, text, 6000, action),
      });
      this.stage.replaceChildren(this.callView.el);
    } else if (!showCall && this.callView) {
      this.callView.dispose();
      this.callView = null;
      this.stage.replaceChildren(this.idle);
    }
    if (c && c.callId !== this.lastCallId && showCall) {
      this.lastCallId = c.callId;
      this.drawer.close(); // the conversation page would cover the call screen
      this.setView('call');
    }
    if (!c) {
      this.lastCallId = null;
      if (this.view === 'call') this.setView('people');
    }
    this.callView?.render();
    this.sidebar.render();
    this.root.classList.toggle('in-call', !!c && !isTerminal(c.status));
    this.renderBanner();
    if (this.diagOpen) this.diagnostics.render();
  }

  private armExitGuard(): void {
    if (this.exitGuard) return;
    // Chrome skips history entries created without a user gesture when Back is pressed (e.g.
    // after an automatic room rejoin) – then arm on the first tap / key press instead.
    const activation = (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation;
    if (activation && !activation.isActive) {
      const arm = () => {
        window.removeEventListener('click', arm, true);
        window.removeEventListener('keydown', arm, true);
        this.armExitGuard();
      };
      window.addEventListener('click', arm, true);
      window.addEventListener('keydown', arm, true);
      return;
    }
    this.exitGuard = backStack.push(() => {
      // Open after the stack has re-armed this entry, so the dialog sits above it.
      setTimeout(() => this.pressBackToExit(), 0);
      return false;
    });
  }

  private lastBackPress = 0;

  /** Back on the root screen: press twice to exit (no dialog). The Android service keeps calls reachable. */
  private pressBackToExit(): void {
    const now = Date.now();
    if (now - this.lastBackPress < 3000) {
      this.lastBackPress = 0;
      this.exitNow();
      return;
    }
    this.lastBackPress = now;
    this.toasts.show('info', 'Press back again to exit', 2800);
  }

  private exitNow(): void {
    if (isNative) return native.exitApp(); // Android: close the screen; the service keeps calls reachable
    this.exiting = true;
    this.exitGuard?.();
    this.exitGuard = null;
    // Back from here lands on dead entries only → the stack keeps going and leaves the app.
    history.back();
    // Nothing to go back to (first page of a tab / some installed apps): try closing the window,
    // otherwise stay and re-arm the prompt.
    setTimeout(() => {
      if (document.visibilityState === 'hidden') return;
      window.close();
      setTimeout(() => {
        this.exiting = false;
        this.armExitGuard();
      }, 300);
    }, 600);
  }

  /** During a call, Back at the top level must not leave the page (that would end the call). */
  private guardCall(active: boolean): void {
    if (active && !this.callGuard) {
      this.callGuard = backStack.push(() => {
        this.toasts.show('info', 'Hang up to leave the call');
        return false;
      });
    } else if (!active && this.callGuard) {
      this.callGuard();
      this.callGuard = null;
    }
  }

  private toggleDiagnostics(force?: boolean, viaBack = false): void {
    const open = force ?? !this.diagOpen;
    if (open && !this.diagBack) this.diagBack = backStack.push(() => this.toggleDiagnostics(false, true));
    if (!open) {
      if (!viaBack) this.diagBack?.();
      this.diagBack = null;
    }
    this.diagOpen = open;
    this.diagnostics.el.hidden = !this.diagOpen;
    this.root.classList.toggle('diag-open', this.diagOpen);
    if (this.diagOpen) this.diagnostics.render();
  }

  /**
   * Mobile sections: People is the root; Live / Call own one history entry, so Back returns to
   * People (a running call keeps going – "Return to call" stays available).
   */
  private setView(view: MobileView, viaBack = false): void {
    if (view === 'people') {
      if (!viaBack) this.viewBack?.();
      this.viewBack = null;
    } else if (!this.viewBack && this.mobile.matches && view !== 'contacts') {
      this.viewBack = backStack.push(() => {
        this.viewBack = null;
        if (this.opts.onPeopleNav) this.opts.onPeopleNav();
        else this.setView('people', true);
      });
    }
    // If returning to the call view, make sure callView is back in the stage
    // (showContacts replaces the stage content, displacing the callView element).
    if (view === 'call' && this.callView && !this.stage.contains(this.callView.el)) {
      this.stage.replaceChildren(this.callView.el);
    }
    this.view = view;
    this.root.dataset.view = view;
    // Notify whenever ContactsScreen becomes the active view so it can reset search state.
    if (view === 'contacts') {
      this.opts.onStageShow?.();
    }
    // Mobile: the bottom tabs choose the sidebar pane (Call tab without a call = call history).
    // Contacts view has no matching sidebar pane — keep current pane.
    if (this.mobile.matches && view !== 'contacts') this.sidebar.setPane(view === 'call' ? 'calls' : view);
    for (const b of this.nav.querySelectorAll('button')) {
      const isActive = b.dataset.view === view || (view === 'contacts' && b.dataset.view === 'people');
      b.setAttribute('aria-current', isActive ? 'page' : 'false');
    }
    this.syncCallBadge();
    this.renderBanner();
  }

  private callNavBadge = h('span', { class: 'badge nav-badge', hidden: true });

  private syncCallBadge(): void {
    const n = this.view === 'call' ? 0 : this.app.history.unseenMissed();
    this.callNavBadge.hidden = !n;
    this.callNavBadge.textContent = n > 9 ? '9+' : String(n);
  }

  private navBtn(view: MobileView, label: string, icon: string, onClick?: () => void): HTMLButtonElement {
    const b = h('button', { 'data-view': view, 'aria-label': label, onclick: onClick ?? (() => this.setView(view)) }, h('span', { html: icon }), h('span', {}, label));
    if (view === 'call') b.append(this.callNavBadge);
    return b;
  }

  // ── rendering ────────────────────────────────────────────────────────────

  private renderAll(): void {
    this.renderBanner();
    this.renderProfile();
    this.renderPills();
    this.sidebar.render();
    this.renderIdleHints();
    this.setView(this.view);
  }

  private renderPills(): void {
    const s = this.app.signaling.status;
    this.sigPill.textContent = s === 'connected' ? 'Signaling ✓' : `Signaling: ${s}`;
    this.sigPill.dataset.state = s === 'connected' ? 'ok' : s === 'unavailable' ? 'bad' : 'warn';
    const online = this.app.network.online;
    const q = this.worstQuality;
    this.netPill.textContent = !online ? 'Offline' : this.app.calls.inCall && q !== 'unknown' ? `Network: ${q}` : 'Online';
    this.netPill.dataset.state = !online || q === 'critical' ? 'bad' : q === 'poor' ? 'warn' : 'ok';
    const push = this.app.push.status;
    const on = push === 'enabled';
    this.pushPill.textContent = on ? '🔔 Push on' : push === 'connecting' ? '🔔 Push…' : '🔕 Push off';
    this.pushPill.dataset.state = on ? 'ok' : push === 'connecting' ? 'warn' : 'bad';
    this.pushPill.title = `Push notifications on this device: ${PUSH_STATUS_LABEL[push]} – open Settings`;
    this.pushPill.setAttribute('aria-label', this.pushPill.title);
  }

  private renderBanner(): void {
    const c = this.app.calls.state;
    const nodes: Node[] = [];
    if (c && !isTerminal(c.status) && this.view !== 'call' && this.callView) {
      nodes.push(h('span', {}, `In call · ${c.remoteUser?.name ?? c.title ?? ''}`), h('button', { class: 'btn small primary', onclick: () => this.setView('call') }, 'Return to call'));
    } else if (this.rejoin && !c) {
      const r = this.rejoin;
      nodes.push(
        h('span', {}, `You left a ${r.kind === 'live' ? 'stream' : 'call'}${r.remote ? ` with ${r.remote.name}` : r.title ? ` “${r.title}”` : ''}.`),
        h('button', { class: 'icon-btn tiny accent', title: 'Rejoin', 'aria-label': 'Rejoin', html: icons.callIn, onclick: () => void this.app.calls.rejoin(r) }),
        h('button', { class: 'icon-btn tiny', title: 'Dismiss', 'aria-label': 'Dismiss', html: icons.close, onclick: () => this.app.calls.dismissRejoin() }),
      );
    }
    if (!nodes.length && this.app.pwa.updateReady) {
      nodes.push(
        h('span', {}, 'A new version of MeshCall is available.'),
        h(
          'button',
          {
            class: 'btn small primary',
            onclick: async () => {
              if (this.app.calls.inCall && !(await confirmDialog({ title: 'Update now?', message: 'Reloading ends your current call.', confirmLabel: 'Reload', danger: true }))) return;
              this.allowUnload = true;
              this.app.pwa.applyUpdate();
            },
          },
          'Reload',
        ),
      );
    }
    this.banner.hidden = nodes.length === 0;
    this.banner.replaceChildren(...nodes);
  }

  private idleHints = h('div', { class: 'idle-hints' });

  private renderIdle(): HTMLElement {
    return h(
      'section',
      { class: 'idle' },
      h('div', { class: 'brand-mark big', html: logo }),
      h('h1', {}, 'MeshCall'),
      this.idleHints,
    );
  }

  private renderIdleHints(): void {
    const { push } = this.app;
    // Only problems the user must act on – no general guidance.
    const hints: Node[] = [];
    if (push.status === 'install-required') hints.push(h('li', {}, 'Install MeshCall to your Home Screen to get call notifications.'));
    if (!window.isSecureContext) hints.push(h('li', { class: 'warn' }, 'Camera, microphone and notifications need HTTPS.'));
    const card = renderEnableNotificationsCard(this.app, () => this.renderIdleHints());
    this.idleHints.replaceChildren(...(card ? [card] : []), ...(hints.length ? [h('ul', {}, ...hints)] : []));
  }
}
