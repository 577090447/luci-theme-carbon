/*!
 * Carbon — Network Topology module (model, SVG wire geometry, Carbon renderer).
 * Zero LuCI dependency: runs identically on OpenWrt routers, static preview & Node tests.
 * Licensed under the Apache License 2.0.
 */
(function (window, document) {
	'use strict';

	const C = window.Carbon = window.Carbon || {};
	const t = (...args) => (typeof C.t === 'function' ? C.t(...args) : String(args[0] || ''));
	const N_ = (s) => s;

	const WIRELESS_NAME = /^(wlan\d|phy[0-9a-z]*-|ath\d|wl\d|ra\d|rai\d|rax\d|mld\d)/;
	const WAN_PROTO = /^(pppoe|ppp|pppoa|pptp|l2tp|qmi|mbim|ncm|modemmanager|3g|wwan|dslite|map|464xlat)$/;
	const SOFTWIRE = /^(dslite|map|464xlat)$/;
	const TUNNEL = /^(wireguard|openvpn|openconnect|openfortivpn|vpnc|sstp|gre|gretap|grev6|grev6tap|vti|vtiv6|xfrm|ipip|6in4|6to4|6rd|vxlan|vxlan6)$/;
	const TUNNEL_DEV = /^(wireguard|tun|tap|ipip|ip6tnl|sit|gre|gretap|ip6gre|ip6gretap|vti|vti6|xfrm|vxlan)$/;
	const IPV6_OVER = /^(6in4|6rd|6to4)$/;
	const VLAN_DEV = /^(.+)\.\d{1,4}$/;
	const MAC_RE = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/;
	const MAX_LINES = 4;
	const MAX_WIRED_PORTS = 8;
	const MAX_NETWORKS = 6;
	const MAX_BYTES_PER_SEC = 50e9;

	const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
	const arr = (v) => (Array.isArray(v) ? v : []);
	const finite = (v) => typeof v === 'number' && Number.isFinite(v);
	const own = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);
	const getOwn = (o, k) => (own(o, k) ? o[k] : undefined);
	const normMac = (v) => {
		const s = String(v || '').trim().toLowerCase();
		return MAC_RE.test(s) && s !== '00:00:00:00:00:00' ? s : null;
	};
	const naturalCmp = (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true });
	const isBridgeDev = (d) => !!d && (d.type === 'bridge' || d.devtype === 'bridge') && Array.isArray(d['bridge-members']);

	function parseIPv4(s) {
		const m = typeof s === 'string' ? /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s) : null;
		if (!m) return null;
		const out = [];
		for (let i = 1; i <= 4; i++) {
			if ((m[i].length > 1 && m[i][0] === '0') || +m[i] > 255) return null;
			out.push(+m[i]);
		}
		return out;
	}

	function parseSpeed(s) {
		const m = /^(\d+)([FH])?/.exec(String(s == null ? '' : s));
		if (!m || +m[1] <= 0) return null;
		return { mbps: +m[1], duplex: m[2] === 'H' ? 'half' : (m[2] === 'F' ? 'full' : null) };
	}

	function formatSpeed(sp) {
		if (!sp || !sp.mbps) return '';
		const v = sp.mbps >= 1000 ? (sp.mbps / 1000) + 'G' : sp.mbps + 'M';
		return v + (sp.duplex === 'full' ? ' FD' : sp.duplex === 'half' ? ' HD' : '');
	}

	function wifiGen(htmode, bandKey) {
		const s = String(htmode || '').toUpperCase();
		if (/^EHT/.test(s)) return 'Wi-Fi 7';
		if (/^HE/.test(s)) return bandKey === '6g' ? 'Wi-Fi 6E' : 'Wi-Fi 6';
		if (/^VHT/.test(s)) return 'Wi-Fi 5';
		if (/^HT/.test(s)) return 'Wi-Fi 4';
		return null;
	}

	function deviceModel(board) {
		board = obj(board);
		const model = String(board.model || '').trim();
		const m = /^([^,]+),(.+)$/.exec(String(board.board_name || ''));
		if (m && (!model || /Qualcomm Technologies|\bRDP\d|reference board|\bEVB\b|\bRFB\b/i.test(model)))
			return m[1].charAt(0).toUpperCase() + m[1].slice(1) + ' ' + m[2].toUpperCase();
		return model || String(board.board_name || '');
	}

	function isWirelessDev(name, dev, knownNames) {
		if (knownNames && knownNames.has(name)) return true;
		if (dev && (dev.devtype === 'wlan' || dev.wireless === true)) return true;
		return WIRELESS_NAME.test(String(name || ''));
	}

	function wirelessNamesFrom(w) {
		const names = new Set();
		const src = obj(w);
		Object.keys(src).forEach((r) => {
			arr(obj(getOwn(src, r)).interfaces).forEach((i) => {
				const n = i && (i.ifname || (i.iwinfo && i.iwinfo.ifname));
				if (typeof n === 'string' && n) names.add(n);
			});
		});
		return names;
	}

	function isExplicitWan(i) {
		return !!(i && i.interface && i.interface !== 'loopback' && (/wan/i.test(i.interface) || WAN_PROTO.test(i.proto || '')));
	}

	function hasLanPeer(i, ifs) {
		if (!i || !i.interface || /^lan$/i.test(i.interface)) return false;
		const l3 = i.l3_device || i.device || '';
		return arr(ifs).some((x) => {
			if (!x || x === i || !x.interface || x.interface === 'loopback') return false;
			if (!/^lan$/i.test(x.interface)) return false;
			const xl3 = x.l3_device || x.device || '';
			return !l3 || !xl3 || xl3 !== l3;
		});
	}

	function routeMetric(i, r) {
		let m = r.metric != null ? +r.metric : +i.metric;
		m = Number.isFinite(m) ? m : 0;
		return r.target === '::' && m === 0 ? 1024 : m;
	}

	function mainTable(i, r) {
		const tbl = r.table != null ? r.table : i[r.target === '::' ? 'ip6table' : 'ip4table'];
		return tbl == null || tbl === '' || tbl === 'main' || tbl === 254 || tbl === '254';
	}

	function defRoute(i) {
		return arr(i.route)
			.filter((r) => r && (r.mask === 0 || r.mask === '0') && (r.target === '0.0.0.0' || r.target === '::') && mainTable(i, r))
			.sort((a, b) => (a.target === '::') - (b.target === '::') || routeMetric(i, a) - routeMetric(i, b))[0] || null;
	}

	const wanRank = (i) => (/^wan$/.test(i.interface) ? 0 : /^wan6$/.test(i.interface) ? 1 : /wan/i.test(i.interface) ? 2 : WAN_PROTO.test(i.proto || '') ? 3 : 4);
	const upIfaces = (ifs) => arr(ifs).filter((i) => i && i.up && i.interface && i.interface !== 'loopback' && (i.l3_device || i.device));
	const cidrs = (list) => arr(list).map((a) => (a && a.address && a.mask != null ? a.address + '/' + a.mask : null)).filter(Boolean);

	function isSharedSwitchPort(switches, port) {
		const sw = getOwn(switches, port);
		return !!(sw && arr(sw.ports).length > 1);
	}

	function uplinkPortSet(uplinks) {
		const set = new Set();
		arr(uplinks).forEach((u) => {
			if (u && u.port && (u.defaultRoute || u.isWan)) set.add(u.port);
		});
		return set;
	}

	function isTunnelIface(i, devs) {
		const d = getOwn(devs, i.l3_device || i.device);
		return TUNNEL.test(i.proto || '') || !!(d && (TUNNEL_DEV.test(d.devtype || '') || d.type === 'tunnel'));
	}

	function rankRouted(up, devs, kernel) {
		const taken = Object.create(null);
		arr(kernel).forEach((x) => {
			if (x && (x.family === 4 || x.family === 6) && typeof x.dev === 'string') {
				const fk = x.family === 6 ? 1 : 0;
				if (!own(taken, fk)) taken[fk] = x.dev;
			}
		});
		return up.map((i, n) => {
			const r = defRoute(i);
			if (!r) return null;
			const sw = SOFTWIRE.test(i.proto || '');
			const family = r.target === '::' ? 1 : 0;
			return {
				i, tunnel: !sw && isTunnelIface(i, devs), softwire: sw, family,
				metric: routeMetric(i, r), taken: getOwn(taken, family) === (i.l3_device || i.device) ? 0 : 1,
				wan: wanRank(i), n
			};
		}).filter(Boolean).sort((a, b) =>
			a.tunnel - b.tunnel || a.family - b.family || a.metric - b.metric || a.taken - b.taken || a.wan - b.wan || a.n - b.n
		);
	}

	function ridingTunnel(ifs, ranked, devs, kernel) {
		if (Array.isArray(kernel)) {
			const pick = (fam) => kernel.find((x) => x && x.family === fam && finite(x.metric));
			const k = pick(4) || pick(6);
			if (!k || typeof k.dev !== 'string') return null;
			const iface = upIfaces(ifs).find((x) => (x.l3_device || x.device) === k.dev && !SOFTWIRE.test(x.proto || '') && isTunnelIface(x, devs));
			return iface ? { i: iface, metric: k.metric } : null;
		}
		const fam = ranked.some((r) => r.family === 0) ? 0 : 1;
		const sameFam = ranked.filter((r) => r.family === fam);
		const tun = sameFam.find((r) => r.tunnel);
		const line = sameFam.find((r) => !r.tunnel);
		return tun && (!line || tun.metric < line.metric) ? { i: tun.i, metric: tun.metric } : null;
	}

	function groupLines(ifs, devs, kernel) {
		const ranked = rankRouted(upIfaces(ifs), devs, kernel);
		let main = ranked[0];
		if (!main) return { groups: [], ranked };
		const at = main.metric;
		const rider = main.tunnel ? null : ridingTunnel(ifs, ranked, devs, kernel);
		if (main.softwire)
			main = ranked.find((r) => !r.tunnel && !r.softwire && r.family === 1) || main;

		const groups = [];
		const add = (g, r) => {
			g.members.push(r.i);
			g.l3.push(r.i.l3_device || r.i.device);
			if (r.family === 0 && typeof r.i.device === 'string') g.dev4.push(r.i.device);
		};
		const start = (r, m) => {
			const g = { r, members: [], metric: m, l3: [], dev4: [] };
			add(g, r);
			groups.push(g);
		};
		start(main, at);
		groups[0].tunnel = rider;
		ranked.forEach((r) => {
			if (r === main || r.softwire || r.tunnel) return;
			const l3 = r.i.l3_device || r.i.device;
			const g = groups.find((x) => x.l3.indexOf(l3) >= 0 || (r.family === 1 && x.dev4.indexOf(l3) >= 0));
			if (g) add(g, r);
			else start(r, r.metric);
		});
		if (groups.length === 1) {
			ranked.forEach((r) => {
				if (r !== main && r.tunnel && r.family === 1 && IPV6_OVER.test(r.i.proto || '')) add(groups[0], r);
			});
		}
		return { groups, ranked };
	}

	function lineNat(x) {
		if (!x || !x.isWan) return null;
		const kinds = arr(x.ipv4).map((a) => {
			const o = parseIPv4(String(a).split('/')[0]);
			if (!o) return null;
			if (o[0] === 10 || (o[0] === 172 && o[1] >= 16 && o[1] <= 31) || (o[0] === 192 && o[1] === 168)) return 'private';
			return o[0] === 100 && o[1] >= 64 && o[1] <= 127 ? 'shared' : null;
		});
		return kinds.length && kinds.every(Boolean) ? kinds[0] : null;
	}

	function buildLine(pick, devs, wlNames, via, ifs) {
		devs = obj(devs);
		const l3 = pick.l3_device || pick.device || null;
		const under = pick.proto === 'pppoe' && typeof pick.device === 'string' && pick.device !== l3 && getOwn(devs, pick.device) ? pick.device : null;
		let dev = under || l3, d = dev ? (getOwn(devs, dev) || null) : null, port = dev;
		const vm = VLAN_DEV.exec(dev || '');
		const vmBase = vm ? getOwn(devs, vm[1]) : null;
		const br = isBridgeDev(d) ? d : (isBridgeDev(vmBase) ? vmBase : null);
		if (br) {
			const members = br['bridge-members'];
			const wired = members.filter((m) => !isWirelessDev(m, getOwn(devs, m), wlNames));
			const eth = wired.filter((m) => { const md = getOwn(devs, m); return md && md.devtype === 'ethernet'; });
			const lit = (m) => { const md = getOwn(devs, m); return md && md.carrier === true; };
			const known = typeof via === 'string' && members.indexOf(via) >= 0 ? via : null;
			if (!known && wired.length > 1) {
				port = null;
			}
			else {
				const next = known || eth.find(lit) || wired.find(lit) || eth[0] || wired[0] || members[0];
				if (next) { dev = next; d = getOwn(devs, dev) || null; }
				port = known || (wired.length === 1 ? wired[0] : null);
			}
		}

		const parentDev = !br && vm ? (getOwn(devs, vm[1]) || null) : null;
		const linkDev = d && parseSpeed(d.speed) ? d : (parentDev || d);

		let statsDev = dev;
		if (!under && d && d.devtype === 'dsa' && d['hw-tc-offload'] && typeof d.conduit === 'string' && getOwn(devs, d.conduit)) {
			const sharedConduit = Object.keys(devs).some((n) => {
				if (n === dev) return false;
				const od = getOwn(devs, n);
				return od && od.conduit === d.conduit;
			});
			if (!sharedConduit) statsDev = d.conduit;
		}

		const route = defRoute(pick);
		const hop = route && route.nexthop;
		const res = {
			iface: pick.interface,
			l3dev: l3,
			dev,
			port,
			statsDev,
			isWan: isExplicitWan(pick) || (!!route && hasLanPeer(pick, ifs)),
			proto: pick.proto || null,
			up: !!pick.up,
			carrier: d ? d.carrier !== false : null,
			speed: linkDev ? parseSpeed(linkDev.speed) : null,
			ipv4: cidrs(pick['ipv4-address']),
			ipv6: cidrs(pick['ipv6-address']),
			gateway: hop && hop !== '0.0.0.0' && hop !== '::' ? hop : null,
			defaultRoute: !!route,
			metric: route ? routeMetric(pick, route) : null,
			dns: arr(pick['dns-server']).filter((s) => typeof s === 'string'),
			ifaces: [pick.interface],
			tunnel: null,
			nat: null,
			rate: null
		};
		res.nat = lineNat(res);
		return res;
	}

	function absorbLine(x, g) {
		const more = (dst, src) => src.forEach((v) => { if (dst.indexOf(v) < 0) dst.push(v); });
		g.members.slice(1).forEach((i) => {
			more(x.ipv4, cidrs(i['ipv4-address']));
			more(x.ipv6, cidrs(i['ipv6-address']));
			more(x.dns, arr(i['dns-server']).filter((v) => typeof v === 'string'));
		});
		x.metric = g.metric;
		x.ifaces = g.members.map((i) => i.interface);
		x.nat = lineNat(x);
		return x;
	}

	function ownConduits(lines) {
		const shared = lines.map((x, k) =>
			lines.some((y, j) => j !== k && x.statsDev && (y.statsDev === x.statsDev || y.dev === x.statsDev))
		);
		lines.forEach((x, k) => {
			if (!shared[k]) return;
			if (x.statsDev !== x.dev) x.statsDev = x.dev;
			else if (x.statsDev !== x.l3dev) x.statsDev = x.l3dev;
		});
		return lines;
	}

	function collectOwnMacs(devs, wireless) {
		const set = new Set();
		const dSrc = obj(devs);
		Object.keys(dSrc).forEach((n) => { const m = normMac(obj(getOwn(dSrc, n)).macaddr); if (m) set.add(m); });
		const wSrc = obj(wireless);
		Object.keys(wSrc).forEach((r) => {
			arr(obj(getOwn(wSrc, r)).interfaces).forEach((i) => {
				const m1 = normMac(obj(i && i.config).macaddr);
				const m2 = normMac(obj(i && i.iwinfo).bssid);
				if (m1) set.add(m1);
				if (m2) set.add(m2);
			});
		});
		return set;
	}

	function resolveUplinks(ifs, devs, wlNames, kernel, fdb, gwMac) {
		devs = obj(devs);
		gwMac = normMac(gwMac);
		const { groups, ranked } = groupLines(ifs, devs, kernel);
		const skipIfaces = new Set();
		const skipDevs = new Set();
		const recordSkip = (u) => {
			if (!u) return;
			if (u.iface) skipIfaces.add(u.iface);
			arr(u.ifaces).forEach((n) => skipIfaces.add(n));
			if (u.l3dev) skipDevs.add(u.l3dev);
			if (u.dev) skipDevs.add(u.dev);
			if (u.tunnel) {
				if (u.tunnel.iface) skipIfaces.add(u.tunnel.iface);
				if (u.tunnel.dev) skipDevs.add(u.tunnel.dev);
			}
		};

		if (!groups.length) {
			const pickWan = (list) =>
				list.find((i) => /^wan$/.test(i.interface)) ||
				list.find((i) => /^wan6$/.test(i.interface)) ||
				list.find((i) => /wan/i.test(i.interface)) ||
				list.find((i) => WAN_PROTO.test(i.proto || '')) || null;
			const up = upIfaces(ifs);
			const allNonLo = arr(ifs).filter((i) => i && i.interface && i.interface !== 'loopback');
			const pick = pickWan(up) || pickWan(allNonLo) || up[0] || null;
			const allUplinks = pick ? [buildLine(pick, devs, wlNames, null, ifs)] : [];
			allUplinks.forEach(recordSkip);
			return { uplinks: allUplinks, allUplinks, overflowUplinks: 0, skipIfaces, skipDevs };
		}

		const gwVia = (l3) => {
			if (!gwMac || !Array.isArray(fdb)) return null;
			const vm = VLAN_DEV.exec(l3 || '');
			const br = vm ? vm[1] : l3;
			let best = null;
			fdb.forEach((h) => {
				if (!h || normMac(h.mac) !== gwMac || h.bridge !== br) return;
				if (typeof h.port !== 'string' || !h.port || isWirelessDev(h.port, getOwn(devs, h.port), wlNames)) return;
				const seen = finite(h.seen) && h.seen >= 0 ? h.seen : Infinity;
				if (!best || seen < best.seen) best = { port: h.port, seen };
			});
			return best ? best.port : null;
		};

		const allUplinks = ownConduits(groups.map((g, idx) => {
			const l3 = g.r.i.l3_device || g.r.i.device;
			const x = absorbLine(buildLine(g.r.i, devs, wlNames, idx === 0 ? gwVia(l3) : null, ifs), g);
			if (idx === 0 && g.tunnel && g.tunnel.i) {
				const ti = g.tunnel.i;
				x.tunnel = {
					iface: ti.interface,
					proto: ti.proto && ti.proto !== 'none' ? ti.proto : null,
					dev: ti.l3_device || ti.device,
					metric: g.tunnel.metric,
					rate: null
				};
			}
			return x;
		}));

		ranked.forEach((r) => {
			if (!r || !r.i) return;
			if (r.i.interface) skipIfaces.add(r.i.interface);
			const rl3 = r.i.l3_device || r.i.device;
			if (rl3) skipDevs.add(rl3);
			if (typeof r.i.device === 'string' && r.i.device) skipDevs.add(r.i.device);
		});
		allUplinks.forEach(recordSkip);

		return {
			uplinks: allUplinks.slice(0, MAX_LINES),
			allUplinks,
			overflowUplinks: Math.max(0, allUplinks.length - MAX_LINES),
			skipIfaces,
			skipDevs
		};
	}

	function resolveFdbPorts(opts) {
		opts = opts || {};
		if (!Array.isArray(opts.fdb) || opts.crowded) return [];
		const devs = obj(opts.devs);
		const switches = obj(opts.switches);
		const wlNames = wirelessNamesFrom(opts.wireless);
		const ownMacs = opts.ownMacs || collectOwnMacs(devs, opts.wireless);
		const gwMac = normMac(opts.gwMac);
		const uplinks = Array.isArray(opts.uplinks)
			? opts.uplinks
			: resolveUplinks(opts.ifs, devs, wlNames, opts.routes || null, opts.fdb, gwMac).allUplinks;
		const uplinkPorts = uplinkPortSet(uplinks);
		const byMac = new Map();
		opts.fdb.forEach((h) => {
			const mac = h && normMac(h.mac);
			if (!mac || ownMacs.has(mac) || mac === gwMac) return;
			if (!h.port || typeof h.port !== 'string') return;
			const seen = finite(h.seen) && h.seen >= 0 ? h.seen : null;
			const prev = byMac.get(mac);
			if (prev && (seen == null || (prev.seen != null && prev.seen <= seen))) return;
			byMac.set(mac, { mac, port: h.port, seen });
		});
		const out = [];
		byMac.forEach((x) => {
			if (isWirelessDev(x.port, getOwn(devs, x.port), wlNames)) return;
			if (uplinkPorts.has(x.port) || isSharedSwitchPort(switches, x.port)) return;
			out.push({ mac: x.mac, port: x.port });
		});
		return out;
	}

	function activePhysicalLanPorts(devs, wlNames, uplinkPorts, switches, allUplinks) {
		devs = obj(devs);
		switches = obj(switches);
		const conduits = new Set();
		Object.keys(devs).forEach((n) => {
			const c = obj(getOwn(devs, n)).conduit;
			if (typeof c === 'string') conduits.add(c);
		});

		const switchDevs = new Set();
		Object.keys(switches).forEach((k) => {
			switchDevs.add(k);
			const vm = VLAN_DEV.exec(k);
			if (vm) switchDevs.add(vm[1]);
			const sd = getOwn(devs, k);
			if (sd && typeof sd.parent === 'string' && sd.parent) switchDevs.add(sd.parent);
		});

		const uplinkBridgeNames = new Set();
		const uplinkVlanParents = new Set();
		arr(allUplinks).forEach((u) => {
			if (!u || (!u.defaultRoute && !u.isWan)) return;
			[u.port, u.dev, u.l3dev].forEach((name) => {
				if (typeof name !== 'string' || !name) return;
				const d = getOwn(devs, name);
				if (isBridgeDev(d)) uplinkBridgeNames.add(name);
				const vm = VLAN_DEV.exec(name);
				if (vm) {
					const bd = getOwn(devs, vm[1]);
					if (isBridgeDev(bd)) uplinkBridgeNames.add(vm[1]);
					else uplinkVlanParents.add(vm[1]);
				}
				if (d && typeof d.parent === 'string' && d.parent) {
					const pd = getOwn(devs, d.parent);
					if (isBridgeDev(pd)) uplinkBridgeNames.add(d.parent);
					else uplinkVlanParents.add(d.parent);
				}
			});
		});

		const nonUplinkBridgeMembers = new Set();
		Object.keys(devs).forEach((n) => {
			if (uplinkBridgeNames.has(n)) return;
			const d = getOwn(devs, n);
			if (isBridgeDev(d)) {
				d['bridge-members'].forEach((m) => { if (typeof m === 'string') nonUplinkBridgeMembers.add(m); });
			}
		});

		const out = [];
		Object.keys(devs).forEach((n) => {
			const d = obj(getOwn(devs, n));
			if (typeof d.parent === 'string' || conduits.has(n) || uplinkPorts.has(n) || switchDevs.has(n)) return;
			if (uplinkVlanParents.has(n) && !nonUplinkBridgeMembers.has(n)) return;
			const isPort = d.devtype === 'dsa' || (d.devtype === 'ethernet' && arr(d['link-supported']).length > 0);
			if (!isPort || isWirelessDev(n, d, wlNames)) return;
			if (d.carrier !== true) return;
			out.push({ port: n, speed: parseSpeed(d.speed), carrier: true });
		});
		return out.sort((a, b) => naturalCmp(a.port, b.port));
	}

	function updateRates(prevMap, devs, now) {
		const next = new Map();
		const rates = new Map();
		if (!finite(now)) return { next, rates };
		const prevBase = prevMap instanceof Map ? prevMap : null;
		devs = obj(devs);
		Object.keys(devs).forEach((name) => {
			const devObj = getOwn(devs, name);
			const s = devObj && devObj.statistics;
			if (!s || !finite(s.rx_bytes) || !finite(s.tx_bytes) || s.rx_bytes < 0 || s.tx_bytes < 0) return;
			const cur = { rx: s.rx_bytes, tx: s.tx_bytes, at: now };
			const prev = prevBase ? prevBase.get(name) : null;
			if (prev) {
				const dt = (now - prev.at) / 1000;
				if (dt >= 0 && dt < 1) { next.set(name, prev); return; }
				if (dt >= 1 && dt <= 15 && cur.rx >= prev.rx && cur.tx >= prev.tx) {
					const rx = (cur.rx - prev.rx) / dt;
					const tx = (cur.tx - prev.tx) / dt;
					if (rx <= MAX_BYTES_PER_SEC && tx <= MAX_BYTES_PER_SEC) rates.set(name, { rx, tx });
				}
			}
			next.set(name, cur);
		});
		return { next, rates };
	}

	function buildRadios(wireless, stations, devRates) {
		// Wireless branches reusing C.wirelessSummary for exact parity with Wireless card
		const summary = typeof C.wirelessSummary === 'function' ? C.wirelessSummary(wireless, stations) : { rows: [], totalClients: null };
		const radioMap = new Map();
		summary.rows.forEach((row) => {
			const rawRadio = obj(wireless && getOwn(wireless, row.radio));
			const cfg = obj(rawRadio.config);
			let grp = radioMap.get(row.radio);
			if (!grp) {
				grp = {
					id: row.radio,
					band: row.band,
					bandKey: row.bandKey,
					channel: row.channel,
					width: row.width,
					gen: wifiGen(cfg.htmode, row.bandKey),
					up: false,
					ifnames: [],
					totalClients: null,
					rate: null,
					ssids: []
				};
				radioMap.set(row.radio, grp);
			}
			else {
				if (!grp.band && row.band) grp.band = row.band;
				if (!grp.bandKey && row.bandKey) grp.bandKey = row.bandKey;
				if (!grp.channel && row.channel) grp.channel = row.channel;
				if (!grp.width && row.width) grp.width = row.width;
				if (!grp.gen || (grp.bandKey === '6g' && grp.gen === 'Wi-Fi 6'))
					grp.gen = wifiGen(cfg.htmode, grp.bandKey) || grp.gen;
			}
			if (row.on) grp.up = true;
			if (row.ifname) grp.ifnames.push(row.ifname);
			const sr = row.ifname ? devRates.get(row.ifname) : null;
			const sRate = sr ? { down: sr.tx, up: sr.rx } : null;
			if (sRate) {
				grp.rate = grp.rate
					? { down: grp.rate.down + sRate.down, up: grp.rate.up + sRate.up }
					: { down: sRate.down, up: sRate.up };
			}
			if (row.on && row.clients != null)
				grp.totalClients = (grp.totalClients == null ? 0 : grp.totalClients) + row.clients;
			grp.ssids.push({
				ifname: row.ifname,
				ssid: row.ssid,
				hidden: row.hidden,
				band: row.band,
				bandKey: row.bandKey,
				encryption: row.encryption,
				open: row.on && !row.encryption,
				on: row.on,
				clients: row.clients,
				rate: sRate
			});
		});
		return Array.from(radioMap.values());
	}

	function buildWired(opts) {
		const { devices, fdb, crowded, fdbAvailable, devs, ifs, wireless, switches, wlNames, ownMacs, allUplinks, gwMac, devRates } = opts;
		const uplinkPorts = uplinkPortSet(allUplinks);
		const wiredDevices = devices ? devices.filter((d) => d && !d.wifi && !d.gateway && !ownMacs.has(normMac(d.macaddr))) : null;
		const portGroups = new Map();
		if (fdbAvailable && wiredDevices) {
			const fdbByMac = new Map(
				resolveFdbPorts({ fdb, crowded, devs, ifs, wireless, switches, ownMacs, uplinks: allUplinks, gwMac })
					.map((x) => [x.mac, x.port])
			);
			wiredDevices.forEach((d) => {
				const port = (typeof d.port === 'string' && d.port) ? d.port : (fdbByMac.get(normMac(d.macaddr)) || null);
				if (typeof port !== 'string' || !port || isWirelessDev(port, getOwn(devs, port), wlNames)) return;
				if (uplinkPorts.has(port) || isSharedSwitchPort(switches, port)) return;
				let pg = portGroups.get(port);
				if (!pg) {
					const pd = getOwn(devs, port);
					const pr = devRates.get(port) || null;
					pg = {
						port,
						speed: pd ? parseSpeed(pd.speed) : null,
						carrier: pd ? pd.carrier !== false : null,
						count: 0,
						macs: [],
						rate: pr ? { down: pr.tx, up: pr.rx } : null
					};
					portGroups.set(port, pg);
				}
				pg.count++;
				pg.macs.push(d.macaddr);
			});
		}
		const sortedPorts = Array.from(portGroups.values()).sort((a, b) => naturalCmp(a.port, b.port));
		const wiredPorts = sortedPorts.slice(0, MAX_WIRED_PORTS);
		const overflowPorts = Math.max(0, sortedPorts.length - wiredPorts.length);
		const wiredMode = fdbAvailable && wiredPorts.length > 0 ? 'ports' : 'aggregate';
		let wiredRate = null;
		const allActivePorts = activePhysicalLanPorts(devs, wlNames, uplinkPorts, switches, allUplinks);
		const ratePorts = wiredMode === 'ports' ? sortedPorts.map((p) => p.port) : allActivePorts.map((p) => p.port);
		ratePorts.forEach((p) => {
			const r = devRates.get(p);
			if (!r) return;
			wiredRate = wiredRate ? { down: wiredRate.down + r.tx, up: wiredRate.up + r.rx } : { down: r.tx, up: r.rx };
		});
		return {
			mode: wiredMode,
			totalCount: wiredDevices ? wiredDevices.length : null,
			rate: wiredRate,
			ports: wiredMode === 'ports' ? wiredPorts : [],
			overflowPorts: wiredMode === 'ports' ? overflowPorts : 0,
			activePorts: allActivePorts.slice(0, MAX_WIRED_PORTS)
		};
	}

	function buildNetworks(ifs, skipIfaces, skipDevs, devRates) {
		const networks = [];
		const seenNetDev = new Set();
		ifs.filter((i) => i && i.up && i.interface && i.interface !== 'loopback' && !skipIfaces.has(i.interface))
			.sort((a, b) => naturalCmp(a.interface, b.interface))
			.forEach((i) => {
				const d = i.l3_device || i.device || '';
				if (d && (skipDevs.has(d) || seenNetDev.has(d))) return;
				if (d) seenNetDev.add(d);
				if (networks.length >= MAX_NETWORKS) return;
				const a4 = arr(i['ipv4-address']).find((a) => a && a.address && a.mask != null);
				const r = d ? devRates.get(d) : null;
				networks.push({
					name: i.interface,
					proto: i.proto || null,
					dev: d || null,
					ip: a4 ? a4.address + '/' + a4.mask : null,
					rate: r ? { down: r.tx, up: r.rx } : null
				});
			});
		return networks;
	}

	function build(input) {
		input = input || {};
		const board = obj(input.board);
		const info = obj(input.info);
		const ifs = arr(input.ifs);
		const devs = obj(input.devs);
		const wireless = input.wireless && typeof input.wireless === 'object' ? input.wireless : null;
		const stations = Array.isArray(input.stations) ? input.stations : null;
		const devices = Array.isArray(input.devices) ? input.devices : null;
		const devRates = input.devRates instanceof Map ? input.devRates : new Map();
		const switches = obj(input.switches);
		const wlNames = wirelessNamesFrom(wireless);
		const ownMacs = collectOwnMacs(devs, wireless);
		const gwDev = devices ? devices.find((d) => d && d.gateway) : null;
		const gwMac = gwDev ? normMac(gwDev.macaddr) : null;
		const fdbAvailable = Array.isArray(input.fdb) && !input.crowded;

		const resolved = resolveUplinks(
			ifs, devs, wlNames,
			Array.isArray(input.routes) ? input.routes : null,
			fdbAvailable ? input.fdb : null,
			gwMac
		);
		const { uplinks, allUplinks, overflowUplinks, skipIfaces, skipDevs } = resolved;
		uplinks.forEach((u) => {
			const r = (u.statsDev && devRates.get(u.statsDev)) || (u.dev && devRates.get(u.dev)) || (u.l3dev && devRates.get(u.l3dev)) || null;
			if (r) u.rate = { down: r.rx, up: r.tx };
			if (u.tunnel) {
				const tr = u.tunnel.dev ? (devRates.get(u.tunnel.dev) || null) : null;
				if (tr) u.tunnel.rate = { down: tr.rx, up: tr.tx };
			}
		});

		const main = uplinks[0] || null;
		const separateLan = !!(main && ifs.some((i) =>
			i && i.up && /^lan$/i.test(i.interface || '') && main.ifaces.indexOf(i.interface) < 0 &&
			(!main.l3dev || (i.l3_device || i.device) !== main.l3dev)
		));
		const mode = main && main.up && main.defaultRoute && !main.isWan && (/^lan$/i.test(main.iface) || !separateLan) ? 'ap' : 'router';
		const online = allUplinks.some((u) => u.up && u.defaultRoute);
		const hasIpv4 = (i) => arr(i['ipv4-address']).some((a) => a && a.address);
		const lanIf = ifs.find((i) => i && i.interface === 'lan' && hasIpv4(i)) ||
			ifs.find((i) => i && i.up && i.interface !== 'loopback' && hasIpv4(i) && (!main || main.ifaces.indexOf(i.interface) < 0));
		const lanAddr = lanIf ? arr(lanIf['ipv4-address']).find((a) => a && a.address) : null;
		const lanIp = lanAddr ? lanAddr.address : null;
		const mainIp = main && main.ipv4[0] ? main.ipv4[0].split('/')[0] : null;

		const router = {
			hostname: board.hostname || 'OpenWrt',
			model: deviceModel(board),
			ip: mode === 'router' ? (lanIp || mainIp || null) : (mainIp || lanIp || null),
			uptime: finite(info.uptime) ? info.uptime : null,
			online
		};

		const radios = buildRadios(wireless, stations, devRates);
		const wired = buildWired({
			devices, fdb: input.fdb, crowded: input.crowded, fdbAvailable,
			devs, ifs, wireless, switches, wlNames, ownMacs, allUplinks, gwMac, devRates
		});
		const networks = radios.length ? [] : buildNetworks(ifs, skipIfaces, skipDevs, devRates);

		return {
			mode,
			router,
			uplinks,
			overflowUplinks,
			radios,
			wired,
			networks,
			totalDevices: devices ? devices.length : null
		};
	}

	C.topologyModel = {
		MAX_LINES,
		MAX_WIRED_PORTS,
		parseSpeed,
		formatSpeed,
		wifiGen,
		deviceModel,
		lineNat,
		resolveFdbPorts,
		updateRates,
		build
	};

	/* ------------------------------------------------------------------
	 * Pure SVG wire geometry & compositor-only WAAPI flow dot helpers
	 * ------------------------------------------------------------------ */
	const WIRE_STEPS = 32;
	const WIRE_MAX_SAMPLES = 512;
	const WIRE_LANE = 10;
	const DOT_GAP = 20;
	const DOT_MAX = 16;
	const DOT_STRIDE = 36;
	const PERIOD = { 1: 1800, 2: 1100, 3: 640 };
	const f1 = (v) => v.toFixed(1);

	function pushQuad(pts, x0, y0, cx, cy, x2, y2) {
		for (let i = 0; i <= 8; i++) {
			const s = i / 8, v = 1 - s;
			pts.push([
				v * v * x0 + 2 * v * s * cx + s * s * x2,
				v * v * y0 + 2 * v * s * cy + s * s * y2
			]);
		}
	}

	function speedTier(bytesPerSec) {
		if (!finite(bytesPerSec) || bytesPerSec <= 6144) return 0;
		if (bytesPerSec > 12.5e6) return 3;
		if (bytesPerSec > 625e3) return 2;
		return 1;
	}

	function curve(a, b) {
		const pts = [];
		if (b.l >= a.r - 2) {
			const x1 = a.r, y1 = a.cy, x2 = b.l, y2 = b.cy, mx = (x1 + x2) / 2;
			for (let i = 0; i <= WIRE_STEPS; i++) {
				const k = i / WIRE_STEPS, u = 1 - k;
				pts.push([
					u * u * u * x1 + 3 * u * k * mx + k * k * k * x2,
					(u * u * u + 3 * u * u * k) * y1 + (3 * u * k * k + k * k * k) * y2
				]);
			}
			return { d: 'M' + f1(x1) + ' ' + f1(y1) + 'C' + f1(mx) + ' ' + f1(y1) + ' ' + f1(mx) + ' ' + f1(y2) + ' ' + f1(x2) + ' ' + f1(y2), pts };
		}
		const x1 = a.l + 18, y1 = a.b, x2 = b.l, y2 = b.cy;
		if (x2 <= x1 + 2)
			return { d: 'M' + f1(x1) + ' ' + f1(y1) + 'V' + f1(b.t), pts: [[x1, y1], [x1, b.t]] };
		const rad = Math.min(8, Math.max(0, y2 - y1), Math.max(0, x2 - x1));
		if (!(rad > 0))
			return { d: 'M' + f1(x1) + ' ' + f1(y1) + 'V' + f1(y2) + 'H' + f1(x2), pts: [[x1, y1], [x1, y2], [x2, y2]] };
		pts.push([x1, y1]);
		pushQuad(pts, x1, y2 - rad, x1, y2, x1 + rad, y2);
		pts.push([x2, y2]);
		return { d: 'M' + f1(x1) + ' ' + f1(y1) + 'V' + f1(y2 - rad) + 'Q' + f1(x1) + ' ' + f1(y2) + ' ' + f1(x1 + rad) + ' ' + f1(y2) + 'H' + f1(x2), pts };
	}

	function extraLine(a, b, k) {
		const pts = [];
		if (b.l >= a.r - 2 && a.cy > b.b) {
			const x1 = a.r, y1 = a.cy, y2 = b.b;
			const x2 = Math.min(b.l + 20 + 14 * (k || 0), (b.l + b.r) / 2);
			const rad = Math.min(8, y1 - y2, x2 - x1);
			if (rad > 0) {
				pts.push([x1, y1]);
				pushQuad(pts, x2 - rad, y1, x2, y1, x2, y1 - rad);
				pts.push([x2, y2]);
				return { d: 'M' + f1(x1) + ' ' + f1(y1) + 'H' + f1(x2 - rad) + 'Q' + f1(x2) + ' ' + f1(y1) + ' ' + f1(x2) + ' ' + f1(y1 - rad) + 'V' + f1(y2), pts };
			}
		}
		if (b.l < a.r - 2 && a.b <= b.t) {
			const x1 = a.l, y1 = a.cy, x2 = b.l + 18 + WIRE_LANE, y2 = b.t;
			const rad = Math.min(8, x1 - x2, y2 - y1);
			if (rad > 0) {
				pts.push([x1, y1]);
				pushQuad(pts, x2 + rad, y1, x2, y1, x2, y1 + rad);
				pts.push([x2, y2]);
				return { d: 'M' + f1(x1) + ' ' + f1(y1) + 'H' + f1(x2 + rad) + 'Q' + f1(x2) + ' ' + f1(y1) + ' ' + f1(x2) + ' ' + f1(y1 + rad) + 'V' + f1(y2), pts };
			}
		}
		return curve(a, b);
	}

	function resample(pts, step) {
		if (!Array.isArray(pts) || pts.length < 2) return { pts: [], len: 0 };
		const cum = [0];
		for (let i = 1; i < pts.length; i++)
			cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
		const len = cum[cum.length - 1];
		if (!finite(len) || !(len > 0)) return { pts: [], len: 0 };
		const st = finite(step) && step > 0 ? step : 8;
		const n = Math.min(WIRE_MAX_SAMPLES, Math.max(1, Math.ceil(len / st)));
		const out = [];
		let j = 1, prev = null;
		for (let i = 0; i <= n; i++) {
			const s = i === n ? len : len * (i / n);
			while (j < pts.length - 1 && cum[j] < s) j++;
			let k = j;
			while (k < pts.length - 1 && cum[k] === cum[k - 1]) k++;
			while (k > 1 && cum[k] === cum[k - 1]) k--;
			const seg = cum[j] - cum[j - 1];
			const frac = seg > 0 ? (s - cum[j - 1]) / seg : 0;
			const dx = pts[k][0] - pts[k - 1][0], dy = pts[k][1] - pts[k - 1][1];
			let deg = Math.atan2(dy, dx) * 180 / Math.PI;
			if (prev != null) {
				while (deg - prev > 180) deg -= 360;
				while (deg - prev < -180) deg += 360;
			}
			prev = deg;
			out.push([
				pts[j - 1][0] + (pts[j][0] - pts[j - 1][0]) * frac,
				pts[j - 1][1] + (pts[j][1] - pts[j - 1][1]) * frac,
				deg
			]);
		}
		return { pts: out, len };
	}

	function keyframes(samples) {
		return arr(samples).map((p) => ({
			transform: 'translate(' + p[0].toFixed(2) + 'px, ' + p[1].toFixed(2) + 'px) rotate(' + p[2].toFixed(1) + 'deg)'
		}));
	}

	const dotCount = (len) => (finite(len) && len > 0 ? Math.min(DOT_MAX, Math.max(1, Math.round(len / DOT_GAP))) : 1);
	const tripMs = (len) => (finite(len) && len > 0 ? (len / DOT_STRIDE) * PERIOD[1] : PERIOD[1]);
	const playbackRate = (tier) => PERIOD[1] / (getOwn(PERIOD, tier) || PERIOD[1]);

	C.topologyWires = { speedTier, curve, extraLine, resample, keyframes, dotCount, tripMs, playbackRate };
})(window, document);
