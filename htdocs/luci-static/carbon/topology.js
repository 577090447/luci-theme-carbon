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
	const BACKHAUL_WL_NAME = /(?:^|-)sta\d|\bsta\d+$|\.sta\d+$|(?:^|-)mesh\d/i;
	const WAN_PROTO = /^(pppoe|ppp|pppoa|pptp|l2tp|qmi|mbim|ncm|modemmanager|3g|wwan|dslite|map|464xlat)$/;
	const SOFTWIRE = /^(dslite|map|464xlat)$/;
	const TUNNEL = /^(wireguard|openvpn|openconnect|openfortivpn|vpnc|sstp|gre|gretap|grev6|grev6tap|vti|vtiv6|xfrm|ipip|6in4|6to4|6rd|vxlan|vxlan6)$/;
	const TUNNEL_DEV = /^(wireguard|tun|tap|ipip|ip6tnl|sit|gre|gretap|ip6gre|ip6gretap|vti|vti6|xfrm|vxlan)$/;
	const IPV6_OVER = /^(6in4|6rd|6to4)$/;
	const VLAN_DEV = /^(.+)\.\d{1,4}$/;
	const MAC_RE = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/;
	const MAX_LINES = 5;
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

	function backhaulWirelessNamesFrom(w) {
		const names = new Set();
		const src = obj(w);
		Object.keys(src).forEach((r) => {
			arr(obj(getOwn(src, r)).interfaces).forEach((i) => {
				if (!i) return;
				const cfgMode = String(obj(i.config).mode || '').toLowerCase();
				const iwMode = String(obj(i.iwinfo).mode || '');
				if (cfgMode !== 'sta' && cfgMode !== 'mesh' && iwMode !== 'Client' && iwMode !== 'Mesh Point') return;
				const n = i.ifname || (i.iwinfo && i.iwinfo.ifname);
				if (typeof n === 'string' && n) names.add(n);
			});
		});
		return names;
	}

	function isWirelessBackhaul(name, bhNames) {
		return !!((bhNames && bhNames.has(name)) || BACKHAUL_WL_NAME.test(String(name || '')));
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

	function defaultRoutes(i) {
		return arr(i && i.route)
			.filter((r) => r && (r.mask === 0 || r.mask === '0') && (r.target === '0.0.0.0' || r.target === '::') && mainTable(i, r))
			.sort((a, b) => (a.target === '::') - (b.target === '::') || routeMetric(i, a) - routeMetric(i, b));
	}

	function defRoute(i) {
		return defaultRoutes(i)[0] || null;
	}

	function normalizeGateways(list) {
		return arr(list).map((e) => {
			if (!e || typeof e !== 'object') return null;
			const mac = normMac(e.mac || e.macaddr);
			if (!mac) return null;
			const ip = typeof e.ip === 'string' && e.ip ? e.ip : (typeof e.ipaddr === 'string' && e.ipaddr ? e.ipaddr : null);
			const dev = typeof e.dev === 'string' && e.dev ? e.dev : null;
			return { ip, dev, mac };
		}).filter(Boolean);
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

	function resolveUplinks(ifs, devs, wlNames, kernel, fdb, gwMac, bhNames, gateways) {
		devs = obj(devs);
		gwMac = normMac(gwMac);
		const gwList = normalizeGateways(gateways);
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

		const matchGwMac = (g, idx) => {
			const hops = [];
			arr(g && g.members).forEach((i) => {
				if (!i) return;
				const ifDevs = [i.l3_device, i.device].filter((d) => typeof d === 'string' && d);
				defaultRoutes(i).forEach((r) => {
					const hop = r && r.nexthop && r.nexthop !== '0.0.0.0' && r.nexthop !== '::' ? r.nexthop : null;
					if (hop) hops.push({ hop, ifDevs });
				});
			});
			if (gwList.length && hops.length) {
				for (let k = 0; k < hops.length; k++) {
					const { hop, ifDevs } = hops[k];
					const exact = gwList.find((e) => e.ip === hop && e.dev && ifDevs.indexOf(e.dev) >= 0);
					if (exact) return exact.mac;
				}
				for (let k = 0; k < hops.length; k++) {
					const { hop } = hops[k];
					const byIp = gwList.find((e) => e.ip === hop && !e.dev);
					if (byIp) return byIp.mac;
				}
			}
			return idx === 0 ? gwMac : null;
		};

		const gwVia = (l3, mac) => {
			if (!mac || !Array.isArray(fdb)) return null;
			const vm = VLAN_DEV.exec(l3 || '');
			const br = vm ? vm[1] : l3;
			let best = null;
			fdb.forEach((h) => {
				if (!h || normMac(h.mac) !== mac || h.bridge !== br) return;
				if (typeof h.port !== 'string' || !h.port) return;
				if (isWirelessDev(h.port, getOwn(devs, h.port), wlNames) && !isWirelessBackhaul(h.port, bhNames)) return;
				const seen = finite(h.seen) && h.seen >= 0 ? h.seen : Infinity;
				if (!best || seen < best.seen) best = { port: h.port, seen };
			});
			return best ? best.port : null;
		};

		const allUplinks = ownConduits(groups.map((g, idx) => {
			const l3 = g.r.i.l3_device || g.r.i.device;
			const x = absorbLine(buildLine(g.r.i, devs, wlNames, gwVia(l3, matchGwMac(g, idx)), ifs), g);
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
		const bhNames = backhaulWirelessNamesFrom(opts.wireless);
		const ownMacs = opts.ownMacs || collectOwnMacs(devs, opts.wireless);
		const gwMac = normMac(opts.gwMac);
		const gwList = normalizeGateways(opts.gateways);
		const gwMacs = new Set();
		if (gwMac) gwMacs.add(gwMac);
		gwList.forEach((e) => gwMacs.add(e.mac));
		arr(opts.devices).forEach((d) => {
			if (d && d.gateway) {
				const m = normMac(d.macaddr);
				if (m) gwMacs.add(m);
			}
		});
		const uplinks = Array.isArray(opts.uplinks)
			? opts.uplinks
			: resolveUplinks(opts.ifs, devs, wlNames, opts.routes || null, opts.fdb, gwMac, bhNames, gwList).allUplinks;
		const uplinkPorts = uplinkPortSet(uplinks);
		const byMac = new Map();
		opts.fdb.forEach((h) => {
			const mac = h && normMac(h.mac);
			if (!mac || ownMacs.has(mac) || gwMacs.has(mac)) return;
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
		const { devices, fdb, crowded, fdbAvailable, devs, ifs, wireless, switches, wlNames, ownMacs, allUplinks, gwMac, gateways, devRates } = opts;
		const uplinkPorts = uplinkPortSet(allUplinks);
		const wiredDevices = devices ? devices.filter((d) => d && !d.wifi && !d.gateway && !ownMacs.has(normMac(d.macaddr))) : null;
		const portGroups = new Map();
		if (fdbAvailable && wiredDevices) {
			const fdbByMac = new Map(
				resolveFdbPorts({ fdb, crowded, devs, ifs, wireless, switches, ownMacs, uplinks: allUplinks, gwMac, gateways, devices })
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
		const bhNames = backhaulWirelessNamesFrom(wireless);
		const ownMacs = collectOwnMacs(devs, wireless);
		const hasGateways = Array.isArray(input.gateways);
		const gateways = hasGateways
			? input.gateways
			: (devices ? devices.filter((d) => d && d.gateway).map((d) => ({ ip: d.ipaddr || null, mac: d.macaddr, dev: null })) : null);
		const gwDev = !hasGateways && devices ? devices.find((d) => d && d.gateway) : null;
		const gwMac = normMac(input.gwMac) || (gwDev ? normMac(gwDev.macaddr) : null);
		const fdbAvailable = Array.isArray(input.fdb) && !input.crowded;

		const resolved = resolveUplinks(
			ifs, devs, wlNames,
			Array.isArray(input.routes) ? input.routes : null,
			fdbAvailable ? input.fdb : null,
			gwMac,
			bhNames,
			gateways
		);
		const { uplinks, allUplinks, overflowUplinks, skipIfaces, skipDevs } = resolved;
		uplinks.forEach((u) => {
			if (!u.up || !u.defaultRoute) return;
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
			devs, ifs, wireless, switches, wlNames, ownMacs, allUplinks, gwMac, gateways, devRates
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
	const BEAM_RATE = { 1: 1, 2: 1.55, 3: 2.35 };
	const BEAM_CAP_PAD = 4;
	const FLOW_MIN_BPS = 1024;
	const FLOW_LOG_MIN = Math.log10(FLOW_MIN_BPS);
	const FLOW_LOG_SPAN = 5.5;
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

	function beamSpec(len) {
		const L = finite(len) && len > 0 ? len : 0;
		const beamLen = Math.round(Math.min(42, Math.max(16, L * 0.28)));
		const headLen = Math.round(Math.max(7, beamLen * 0.42));
		const glowLen = Math.round(beamLen * 1.18);
		const restGap = Math.round(Math.min(110, Math.max(46, L * 0.42)));
		const period = Math.ceil(L + glowLen + restGap);
		const duration = Math.round(Math.min(2800, Math.max(1250, period * 7.6)));
		return { beamLen, headLen, glowLen, restGap, period, duration, capPad: BEAM_CAP_PAD };
	}

	const beamRate = (tier) => getOwn(BEAM_RATE, tier) || 1;

	function flowRate(bytesPerSec) {
		if (!finite(bytesPerSec) || bytesPerSec < FLOW_MIN_BPS) return 0;
		const t = Math.min(1, Math.max(0, (Math.log10(bytesPerSec) - FLOW_LOG_MIN) / FLOW_LOG_SPAN));
		return +(0.45 * Math.pow(9.5, t)).toFixed(3);
	}

	function flowOpacity(bytesPerSec) {
		if (!finite(bytesPerSec) || bytesPerSec < FLOW_MIN_BPS) return 0;
		const t = Math.min(1, Math.max(0, (Math.log10(bytesPerSec) - FLOW_LOG_MIN) / 4));
		return +(0.62 + 0.38 * t).toFixed(3);
	}

	C.topologyWires = { speedTier, curve, extraLine, resample, keyframes, dotCount, tripMs, playbackRate, beamSpec, beamRate, flowRate, flowOpacity };

	/* ------------------------------------------------------------------
	 * Carbon frosted-glass Network Topology Panel renderer
	 * ------------------------------------------------------------------ */
	const SVGNS = 'http://www.w3.org/2000/svg';
	const COLORS = {
		accent: 'var(--cb-accent)', blue: 'var(--cb-blue)', green: 'var(--cb-green)',
		teal: 'var(--cb-teal)', purple: 'var(--cb-purple)', indigo: 'var(--cb-indigo)',
		orange: 'var(--cb-orange)', red: 'var(--cb-red)', gray: 'var(--cb-gray)'
	};
	const BAND_COLOR = { '2g': COLORS.teal, '5g': COLORS.blue, '6g': COLORS.purple, '60g': COLORS.indigo };
	const PROTO_LABEL = { static: N_('Static address'), dhcp: N_('DHCP client'), pppoe: N_('PPPoE'), none: N_('Unmanaged') };

	function svgEl(tag, attrs) {
		const el = document.createElementNS(SVGNS, tag);
		if (attrs) Object.keys(attrs).forEach((k) => el.setAttribute(k, attrs[k]));
		return el;
	}

	const countText = (n) => (n === 1 ? t('%d device', 1) : t('%d devices', n));
	const fmtRate = (bps) => (bps == null ? '—' : C.fmt.bytesStr(bps, true));
	const isReducedMotion = () => !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
	const SAFE_DATA_IMAGE_RE = /^data:image\/(png|jpe?g|gif|webp|avif|svg\+xml)[;,]/i;
	const UNSAFE_LOGO_SCHEME_RE = /^(?:javascript|vbscript):/i;
	const DATA_SCHEME_RE = /^data:/i;

	function resolveCustomLogoSrc() {
		const el = document.querySelector('.cb-brand-logo[data-custom]');
		if (!el) return null;
		const raw = el.getAttribute('src');
		const src = typeof raw === 'string' ? raw.trim() : '';
		if (!src) return null;
		const compact = src.replace(/[\u0000-\u0020]+/g, '');
		if (UNSAFE_LOGO_SCHEME_RE.test(compact)) return null;
		if (DATA_SCHEME_RE.test(compact) && !SAFE_DATA_IMAGE_RE.test(compact)) return null;
		return src;
	}

	function syncRouterLogo(n) {
		const src = resolveCustomLogoSrc();
		if (n.routerLogoSrc === src) return;
		n.routerLogoSrc = src;
		n.routerIco.classList.toggle('custom', !!src);
		if (src) {
			n.routerIco.innerHTML = '';
			n.routerIco.appendChild(C.h('img', { src, alt: '' }));
		}
		else {
			n.routerIco.innerHTML = C.logo();
		}
	}

	function structKey(m) {
		if (!m) return 'empty';
		const w = obj(m.wired);
		return JSON.stringify([
			m.mode,
			arr(m.uplinks).map((u) => u.iface),
			m.overflowUplinks || 0,
			arr(m.radios).map((r) => [r.id, arr(r.ssids).map((s) => s.ifname || s.ssid)]),
			w.mode,
			w.mode === 'ports' ? arr(w.ports).map((p) => p.port) : arr(w.activePorts).map((p) => p.port),
			w.overflowPorts || 0,
			arr(m.networks).map((n) => n.name)
		]);
	}

	function TopologyPanel(opts) {
		opts = opts || {};
		this.onFilter = typeof opts.onFilter === 'function' ? opts.onFilter : () => {};
		this.onNavigate = typeof opts.onNavigate === 'function' ? opts.onNavigate : () => {};
		this.urls = opts.urls || {};
		this.key = '';
		this.model = null;
		this.nodes = null;
		this.wireMap = Object.create(null);
		this.wireRaf = 0;
		this.ro = null;
		this._laidOut = false;
		this._destroyed = false;

		const h = C.h;
		this.countEl = h('span', { class: 'cb-topo-count' });
		this.legendEl = h('span', { class: 'cb-topo-legend', 'aria-hidden': 'true' }, [
			h('span', { class: 'cb-topo-leg is-down' }, [
				h('span', { class: 'cb-topo-leg-bar' }),
				h('span', { text: t('Download') })
			]),
			h('span', { class: 'cb-topo-leg is-up' }, [
				h('span', { class: 'cb-topo-leg-bar' }),
				h('span', { text: t('Upload') })
			])
		]);
		this.statusEl = h('span', { class: 'cb-pill sm off', text: '…' });
		this.viewAllBtn = h('button', { type: 'button', class: 'cb-card-link cb-topo-all-btn', text: t('View devices') });
		this.viewAllBtn.addEventListener('click', () => this.onFilter(null));

		this.svg = svgEl('svg', { class: 'cb-topo-wires', 'aria-hidden': 'true', focusable: 'false' });
		this.wireLayer = svgEl('g', { class: 'cb-topo-wire-layer' });
		this.beamLayer = svgEl('g', { class: 'cb-topo-beam-layer' });
		this.pinLayer = svgEl('g', { class: 'cb-topo-pin-layer' });
		this.svg.appendChild(this.wireLayer);
		this.svg.appendChild(this.beamLayer);
		this.svg.appendChild(this.pinLayer);
		this.grid = h('div', { class: 'cb-topo-grid' });
		this.stage = h('div', { class: 'cb-topo-stage' }, [this.svg, this.grid]);

		this.el = h('div', { class: 'cb-card cb-topology span-12', 'data-panel-key': 'topology' }, [
			h('div', { class: 'cb-card-head' }, [
				h('h3', null, [t('Network topology'), this.countEl]),
				h('div', { class: 'cb-topo-head-aside' }, [this.legendEl, this.statusEl, this.viewAllBtn])
			]),
			this.stage
		]);

		this._onVis = () => {
			if (this._destroyed) return;
			if (document.hidden) this.stopFlows();
			else {
				this.paintWireState();
				this.scheduleWires();
			}
		};
		document.addEventListener('visibilitychange', this._onVis);
		this._rmMq = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
		this._onMotion = () => {
			if (this._destroyed) return;
			this.paintWireState();
		};
		if (this._rmMq) {
			if (typeof this._rmMq.addEventListener === 'function')
				this._rmMq.addEventListener('change', this._onMotion);
			else if (typeof this._rmMq.addListener === 'function')
				this._rmMq.addListener(this._onMotion);
		}
		const RO = window.ResizeObserver || (typeof ResizeObserver === 'function' ? ResizeObserver : null);
		if (typeof RO === 'function') {
			this.ro = new RO(() => this.scheduleWires());
			this.ro.observe(this.stage);
		}
		else {
			this._onResize = () => this.scheduleWires();
			window.addEventListener('resize', this._onResize, { passive: true });
		}
	}

	TopologyPanel.structKey = structKey;

	TopologyPanel.prototype.render = function (model) {
		if (this._destroyed) return;
		this.model = model || null;
		const k = structKey(this.model);
		if (k !== this.key) {
			this.key = k;
			this.buildSkeleton(this.model);
		}
		if (!this.model) {
			if (this.wireRaf && typeof window.cancelAnimationFrame === 'function')
				window.cancelAnimationFrame(this.wireRaf);
			this.wireRaf = 0;
			this._laidOut = false;
			this.countEl.textContent = '';
			this.statusEl.className = 'cb-pill sm off';
			this.statusEl.textContent = '…';
			return;
		}
		this.updateContent(this.model);
		this.scheduleWires();
	};

	TopologyPanel.prototype.buildSkeleton = function (m) {
		const h = C.h;
		this._laidOut = false;
		this.stopFlows();
		Object.keys(this.wireMap).forEach((k) => {
			const g = this.wireMap[k];
			if (g.base.parentNode) g.base.parentNode.removeChild(g.base);
			if (g.fw.parentNode) g.fw.parentNode.removeChild(g.fw);
			delete this.wireMap[k];
		});
		while (this.pinLayer.firstChild) this.pinLayer.removeChild(this.pinLayer.firstChild);
		this.pinKey = '';
		this.grid.innerHTML = '';
		if (!m) {
			this.nodes = null;
			return;
		}

		const n = { extra: [], radios: [], wiredPorts: [], activePortPills: [], networks: [] };

		// 1. Left column: primary uplink + optional extra WAN lines
		n.gwKicker = h('span', { class: 'cb-topo-kicker' });
		n.gwTag = h('span', { class: 'cb-topo-tag hidden' });
		n.gwTitle = h('span', { class: 'cb-topo-title cb-mono' });
		n.gwSub = h('span', { class: 'cb-topo-sub' });
		n.gwIco = h('span', { class: 'cb-ico', style: '--c:' + COLORS.green, html: C.icon('globe') });
		n.gw = h('button', { type: 'button', class: 'cb-topo-node cb-topo-gw' }, [
			n.gwIco,
			h('span', { class: 'cb-topo-body' }, [
				h('span', { class: 'cb-topo-kicker-row' }, [n.gwKicker, n.gwTag]),
				n.gwTitle,
				n.gwSub
			])
		]);
		n.gw.addEventListener('click', () => this.onNavigate('network'));

		const upColChildren = [n.gw];
		if (m.uplinks.length > 1 || m.overflowUplinks > 0) {
			const extraWrap = h('div', { class: 'cb-topo-extras' });
			m.uplinks.slice(1).forEach((u) => {
				const en = {
					iface: u.iface,
					kicker: h('span', { class: 'cb-topo-kicker' }),
					title: h('span', { class: 'cb-topo-title cb-mono' }),
					sub: h('span', { class: 'cb-topo-sub cb-mono' })
				};
				en.el = h('button', { type: 'button', class: 'cb-topo-node cb-topo-extra' }, [
					h('span', { class: 'cb-ico', style: '--c:' + COLORS.teal, html: C.icon('globe') }),
					h('span', { class: 'cb-topo-body' }, [en.kicker, en.title, en.sub])
				]);
				en.el.addEventListener('click', () => this.onNavigate('network'));
				n.extra.push(en);
				extraWrap.appendChild(en.el);
			});
			if (m.overflowUplinks > 0) {
				const moreWanBtn = h('button', { type: 'button', class: 'cb-topo-node cb-topo-extra cb-topo-extra-more', text: t('+%d more', m.overflowUplinks) });
				moreWanBtn.addEventListener('click', () => this.onNavigate('network'));
				n.extraMore = moreWanBtn;
				extraWrap.appendChild(moreWanBtn);
			}
			upColChildren.push(extraWrap);
		}
		const colUp = h('div', { class: 'cb-topo-col cb-topo-col-up' }, upColChildren);

		// 2. Link capsule between primary uplink and router
		n.dnVal = h('span', { class: 'cb-topo-rate cb-topo-dn cb-mono' });
		n.upVal = h('span', { class: 'cb-topo-rate cb-topo-up cb-mono' });
		n.linkMeta = h('span', { class: 'cb-topo-link-meta cb-mono' });
		n.tunnelText = h('span');
		n.tunnelBadge = h('span', { class: 'cb-topo-tunnel hidden' }, [
			h('span', { class: 'cb-topo-tunnel-ico', html: C.icon('lock') }),
			n.tunnelText
		]);
		n.link = h('div', { class: 'cb-topo-link' }, [
			h('div', { class: 'cb-topo-rates' }, [n.dnVal, n.upVal]),
			n.linkMeta,
			n.tunnelBadge
		]);
		const colLink = h('div', { class: 'cb-topo-col cb-topo-col-link' }, [n.link]);

		// 3. Center hub: this router
		n.routerIco = h('span', { class: 'cb-topo-logo' });
		n.routerLogoSrc = undefined;
		syncRouterLogo(n);
		n.rtTitle = h('span', { class: 'cb-topo-title' });
		n.rtModel = h('span', { class: 'cb-topo-sub' });
		n.rtIp = h('span', { class: 'cb-topo-sub cb-mono' });
		n.rtUp = h('span', { class: 'cb-topo-sub' });
		n.router = h('button', { type: 'button', class: 'cb-topo-node cb-topo-router' }, [
			n.routerIco,
			h('span', { class: 'cb-topo-body' }, [n.rtTitle, n.rtModel, n.rtIp, n.rtUp])
		]);
		n.router.addEventListener('click', () => this.onNavigate('network'));
		const colRouter = h('div', { class: 'cb-topo-col cb-topo-col-router' }, [n.router]);

		// 4. Right column: downstream branches (radios + wired + optional pure-wired networks)
		const branches = h('div', { class: 'cb-topo-branches' });

		m.radios.forEach((r) => {
			const rn = {
				id: r.id,
				bandKey: r.bandKey,
				badge: h('span', { class: 'cb-band' + (r.bandKey ? ' cb-band-' + r.bandKey : '') }),
				gen: h('span', { class: 'cb-topo-gen' }),
				meta: h('span', { class: 'cb-topo-sub' }),
				rate: h('span', { class: 'cb-topo-branch-rate cb-mono' }),
				ssids: []
			};
			rn.head = h('button', { type: 'button', class: 'cb-topo-branch-head' }, [
				h('span', { class: 'cb-topo-branch-title' }, [rn.badge, rn.gen]),
				rn.rate,
				rn.meta
			]);
			rn.head.addEventListener('click', () => {
				const cur = this.model && this.model.radios.find((x) => x.id === r.id);
				if (cur && cur.totalClients > 0)
					this.onFilter({ type: 'radio', ifnames: cur.ifnames.slice(), label: cur.band || cur.id });
				else
					this.onNavigate('wireless');
			});

			const rowsWrap = h('div', { class: 'cb-topo-rows' });
			r.ssids.forEach((s, si) => {
				const sn = {
					key: s.ifname || s.ssid,
					ifname: s.ifname,
					name: h('span', { class: 'cb-topo-row-name' }),
					warn: h('span', { class: 'cb-topo-warn hidden', role: 'img', 'aria-label': t('Open network'), title: t('Open network'), html: C.icon('lock') }),
					count: h('span', { class: 'cb-topo-count-btn' })
				};
				sn.el = h('button', { type: 'button', class: 'cb-topo-row' }, [
					h('span', { class: 'cb-topo-row-main' }, [sn.name, sn.warn]),
					sn.count
				]);
				sn.el.addEventListener('click', () => {
					const curR = this.model && this.model.radios.find((x) => x.id === r.id);
					const curS = curR && (
						(curR.ssids[si] && (curR.ssids[si].ifname || curR.ssids[si].ssid) === sn.key)
							? curR.ssids[si]
							: curR.ssids.find((x) => (x.ifname || x.ssid) === sn.key)
					);
					if (curS && curS.ifname && curS.on) {
						const lbl = (curS.ssid || t('Hidden network')) + (curS.band ? ' · ' + curS.band : '');
						this.onFilter({ type: 'ssid', ifname: curS.ifname, label: lbl });
					}
					else {
						this.onNavigate('wireless');
					}
				});
				rn.ssids.push(sn);
				rowsWrap.appendChild(sn.el);
			});

			rn.el = h('div', { class: 'cb-topo-node cb-topo-branch cb-topo-radio' }, [rn.head, rowsWrap]);
			n.radios.push(rn);
			branches.appendChild(rn.el);
		});

		// Wired branch
		n.wiredRate = h('span', { class: 'cb-topo-branch-rate cb-mono' });
		n.wiredCount = h('span', { class: 'cb-topo-count-btn' });
		n.wiredHead = h('button', { type: 'button', class: 'cb-topo-branch-head cb-topo-wired-head' }, [
			h('span', { class: 'cb-topo-branch-title' }, [
				h('span', { class: 'cb-ico cb-topo-ico-sm', style: '--c:' + COLORS.indigo, html: C.icon('ports') }),
				h('span', { text: t('Wired') })
			]),
			n.wiredRate,
			n.wiredCount
		]);
		n.wiredHead.addEventListener('click', () => this.onFilter({ type: 'wired', label: t('Wired') }));

		const wiredBody = h('div', { class: 'cb-topo-rows' });
		if (m.wired.mode === 'ports') {
			m.wired.ports.forEach((p) => {
				const pn = {
					port: p.port,
					name: h('span', { class: 'cb-topo-row-name cb-mono' }),
					speed: h('span', { class: 'cb-topo-speed' }),
					rate: h('span', { class: 'cb-topo-row-rate cb-mono' }),
					count: h('span', { class: 'cb-topo-count-btn' })
				};
				pn.el = h('button', { type: 'button', class: 'cb-topo-row' }, [
					h('span', { class: 'cb-topo-row-main' }, [pn.name, pn.speed]),
					pn.rate,
					pn.count
				]);
				pn.el.addEventListener('click', () => this.onFilter({ type: 'port', port: p.port, label: p.port }));
				n.wiredPorts.push(pn);
				wiredBody.appendChild(pn.el);
			});
			if (m.wired.overflowPorts > 0) {
				const moreBtn = h('button', { type: 'button', class: 'cb-topo-row cb-topo-row-more', text: t('+%d ports', m.wired.overflowPorts) });
				moreBtn.addEventListener('click', () => this.onFilter({ type: 'wired', label: t('Wired') }));
				wiredBody.appendChild(moreBtn);
			}
		}
		else if (m.wired.activePorts.length) {
			const pills = h('div', { class: 'cb-topo-port-pills' });
			m.wired.activePorts.forEach((p) => {
				const pill = h('span', { class: 'cb-topo-port-pill cb-mono' });
				n.activePortPills.push({ port: p.port, el: pill });
				pills.appendChild(pill);
			});
			wiredBody.appendChild(pills);
		}
		n.wired = h('div', { class: 'cb-topo-node cb-topo-branch cb-topo-wired' }, [n.wiredHead, wiredBody]);
		branches.appendChild(n.wired);

		// Extra logical networks when no wireless hardware exists
		m.networks.forEach((net) => {
			const nn = {
				name: net.name,
				title: h('span', { class: 'cb-topo-title' }),
				sub: h('span', { class: 'cb-topo-sub cb-mono' }),
				rate: h('span', { class: 'cb-topo-branch-rate cb-mono' })
			};
			nn.el = h('button', { type: 'button', class: 'cb-topo-node cb-topo-net' }, [
				h('span', { class: 'cb-ico cb-topo-ico-sm', style: '--c:' + COLORS.teal, html: C.icon('globe') }),
				h('span', { class: 'cb-topo-body' }, [nn.title, nn.sub]),
				nn.rate
			]);
			nn.el.addEventListener('click', () => this.onNavigate('network'));
			n.networks.push(nn);
			branches.appendChild(nn.el);
		});

		const colDown = h('div', { class: 'cb-topo-col cb-topo-col-down' }, [branches]);
		this.grid.appendChild(colUp);
		this.grid.appendChild(colLink);
		this.grid.appendChild(colRouter);
		this.grid.appendChild(colDown);
		this.nodes = n;
	};

	TopologyPanel.prototype.updateContent = function (m) {
		const n = this.nodes;
		if (!n || !m) return;

		this.countEl.textContent = m.totalDevices != null ? String(m.totalDevices) : '';
		this.statusEl.className = 'cb-pill sm ' + (m.router.online ? 'ok' : 'bad');
		this.statusEl.textContent = m.router.online ? t('Online') : t('Offline');

		// Primary uplink
		const main = m.uplinks[0] || null;
		const mainActive = !!(main && main.up && main.defaultRoute);
		const multi = m.uplinks.length > 1;
		n.gw.classList.toggle('is-off', !mainActive);
		n.gwIco.style.setProperty('--c', mainActive ? COLORS.green : COLORS.gray);
		n.gwKicker.textContent = multi && main ? main.iface.toUpperCase() : (m.mode === 'ap' ? t('Upstream gateway') : t('Internet'));
		n.gwTag.classList.toggle('hidden', !multi);
		if (multi) n.gwTag.textContent = mainActive && main.tunnel ? t('Via %s', main.tunnel.iface) : t('Default route');

		const mainIp = main && main.ipv4[0] ? main.ipv4[0].split('/')[0] : null;
		n.gwTitle.textContent = !mainActive
			? t('No default route')
			: (m.mode === 'ap'
				? (main.gateway || mainIp || main.l3dev || t('No default route'))
				: (mainIp || main.gateway || main.l3dev || t('No default route')));
		const protoStr = main && main.proto ? (getOwn(PROTO_LABEL, main.proto) ? t(PROTO_LABEL[main.proto]) : main.proto.toUpperCase()) : '';
		const natStr = main && main.nat === 'private' ? t('Double NAT') : (main && main.nat === 'shared' ? t('CGNAT') : '');
		const dnsStr = main && main.dns[0] ? 'DNS ' + main.dns[0] : '';
		n.gwSub.textContent = (mainActive || (main && main.isWan) ? [protoStr, natStr || dnsStr].filter(Boolean).join(' · ') : '') || '—';
		n.gw.title = mainActive
			? [
				main.iface ? main.iface.toUpperCase() : '',
				m.mode === 'ap' ? mainIp : (main.gateway ? t('Gateway') + ' ' + main.gateway : ''),
				main.ipv6[0] ? main.ipv6[0] : ''
			].filter(Boolean).join('\n')
			: (main && main.isWan && main.iface ? main.iface.toUpperCase() : '');

		// Link capsule
		n.dnVal.textContent = '↓ ' + fmtRate(mainActive && main.rate ? main.rate.down : null);
		n.upVal.textContent = '↑ ' + fmtRate(mainActive && main.rate ? main.rate.up : null);
		n.linkMeta.textContent = (main && (mainActive || main.isWan) ? [main.dev, C.topologyModel.formatSpeed(main.speed)].filter(Boolean).join(' · ') : '') || '—';
		const tun = mainActive && main.tunnel ? main.tunnel : null;
		n.tunnelBadge.classList.toggle('hidden', !tun);
		if (tun) {
			n.tunnelText.textContent = [tun.iface, tun.proto ? tun.proto.toUpperCase() : ''].filter(Boolean).join(' · ');
			n.tunnelBadge.title = tun.rate ? '↓ ' + fmtRate(tun.rate.down) + ' · ↑ ' + fmtRate(tun.rate.up) : tun.iface;
		}
		else {
			n.tunnelBadge.title = '';
		}

		// Extra WAN lines
		n.extra.forEach((en) => {
			const u = m.uplinks.find((x) => x.iface === en.iface);
			if (!u) return;
			const active = !!(u.up && u.defaultRoute);
			en.el.classList.toggle('is-off', u.carrier === false || !active);
			en.kicker.textContent = u.iface.toUpperCase();
			en.title.textContent = (u.ipv4[0] && u.ipv4[0].split('/')[0]) || u.gateway || u.l3dev || '—';
			en.sub.textContent = active && u.rate
				? (u.rate.down + u.rate.up > 0 ? '↓ ' + fmtRate(u.rate.down) + ' · ↑ ' + fmtRate(u.rate.up) : t('Idle'))
				: '—';
		});

		// Router hub
		syncRouterLogo(n);
		n.rtTitle.textContent = m.router.hostname;
		n.rtModel.textContent = m.router.model || '';
		n.rtModel.classList.toggle('hidden', !m.router.model);
		n.rtIp.textContent = m.router.ip || '—';
		n.rtUp.textContent = m.router.uptime != null ? t('Uptime') + ' · ' + C.fmt.duration(m.router.uptime) : '';
		n.rtUp.classList.toggle('hidden', m.router.uptime == null);

		// Wireless branches
		n.radios.forEach((rn) => {
			const r = m.radios.find((x) => x.id === rn.id);
			if (!r) return;
			rn.el.classList.toggle('is-off', !r.up);
			rn.badge.className = 'cb-band' + (r.bandKey ? ' cb-band-' + r.bandKey : '');
			rn.badge.textContent = r.band || r.id;
			rn.gen.textContent = r.gen || '';
			rn.gen.classList.toggle('hidden', !r.gen);
			rn.meta.textContent = [r.channel ? 'CH ' + r.channel : null, r.width].filter(Boolean).join(' · ');
			rn.rate.textContent = !r.up ? t('Off') : (r.rate ? '↓ ' + fmtRate(r.rate.down) : '');
			rn.ssids.forEach((sn, si) => {
				const s = (r.ssids[si] && (r.ssids[si].ifname || r.ssids[si].ssid) === sn.key)
					? r.ssids[si]
					: r.ssids.find((x) => (x.ifname || x.ssid) === sn.key);
				if (!s) return;
				sn.el.classList.toggle('is-off', !s.on);
				sn.name.textContent = s.ssid || t('Hidden network');
				sn.warn.classList.toggle('hidden', !s.open);
				if (!s.on) sn.count.textContent = t('Off');
				else if (s.clients != null) sn.count.textContent = countText(s.clients) + ' ›';
				else sn.count.textContent = t('On');
			});
		});

		// Wired branch
		n.wiredRate.textContent = m.wired.rate ? '↓ ' + fmtRate(m.wired.rate.down) : '';
		n.wiredCount.textContent = m.wired.totalCount != null ? countText(m.wired.totalCount) + ' ›' : '—';
		n.wiredPorts.forEach((pn) => {
			const p = m.wired.ports.find((x) => x.port === pn.port);
			if (!p) return;
			pn.name.textContent = p.port;
			pn.speed.textContent = C.topologyModel.formatSpeed(p.speed);
			pn.speed.classList.toggle('hidden', !pn.speed.textContent);
			pn.rate.textContent = p.rate && (p.rate.down + p.rate.up > 0) ? '↓ ' + fmtRate(p.rate.down) : '';
			pn.count.textContent = countText(p.count) + ' ›';
		});
		n.activePortPills.forEach((ap) => {
			const p = m.wired.activePorts.find((x) => x.port === ap.port);
			if (!p) return;
			ap.el.textContent = p.speed ? p.port + ' · ' + C.topologyModel.formatSpeed(p.speed) : p.port;
		});

		// Extra networks (pure wired)
		n.networks.forEach((nn) => {
			const net = m.networks.find((x) => x.name === nn.name);
			if (!net) return;
			nn.title.textContent = net.name.toUpperCase();
			nn.sub.textContent = net.ip || net.dev || '—';
			nn.rate.textContent = net.rate && (net.rate.down + net.rate.up > 0) ? '↓ ' + fmtRate(net.rate.down) : '';
		});
	};

	TopologyPanel.prototype.wireList = function () {
		const n = this.nodes, m = this.model, out = [];
		if (!n || !m) return out;
		const ratePair = (r) => ({
			down: r && finite(r.down) && r.down > 0 ? r.down : 0,
			up: r && finite(r.up) && r.up > 0 ? r.up : 0
		});
		const main = m.uplinks[0];
		const mainActive = !!(main && main.up && main.defaultRoute);
		const mainR = mainActive ? ratePair(main.rate) : { down: 0, up: 0 };
		out.push({ key: 'gw', from: n.gw, to: n.router, down: mainR.down, up: mainR.up, bps: mainR.down + mainR.up, color: COLORS.accent, main: true });
		n.extra.forEach((en, idx) => {
			const u = m.uplinks.find((x) => x.iface === en.iface);
			const r = u && u.up && u.defaultRoute ? ratePair(u.rate) : { down: 0, up: 0 };
			out.push({ key: 'x:' + en.iface, from: en.el, to: n.router, down: r.down, up: r.up, bps: r.down + r.up, color: COLORS.teal, extraIdx: idx });
		});
		n.radios.forEach((rn) => {
			const rad = m.radios.find((x) => x.id === rn.id);
			const r = ratePair(rad && rad.rate);
			const bk = rad ? rad.bandKey : rn.bandKey;
			out.push({ key: 'r:' + rn.id, from: n.router, to: rn.el, down: r.down, up: r.up, bps: r.down + r.up, color: getOwn(BAND_COLOR, bk) || COLORS.blue });
		});
		const wR = ratePair(m.wired.rate);
		out.push({ key: 'w', from: n.router, to: n.wired, down: wR.down, up: wR.up, bps: wR.down + wR.up, color: COLORS.indigo });
		n.networks.forEach((nn) => {
			const net = m.networks.find((x) => x.name === nn.name);
			const r = ratePair(net && net.rate);
			out.push({ key: 'n:' + nn.name, from: n.router, to: nn.el, down: r.down, up: r.up, bps: r.down + r.up, color: COLORS.teal });
		});
		return out;
	};

	TopologyPanel.prototype.scheduleWires = function () {
		if (this._destroyed || this.wireRaf || typeof window.requestAnimationFrame !== 'function') return;
		this.wireRaf = window.requestAnimationFrame(() => {
			this.wireRaf = 0;
			this.drawWires();
		});
	};

	TopologyPanel.prototype.drawWires = function () {
		if (this._destroyed) return;
		if (!this.nodes || !this.stage.isConnected) {
			this._laidOut = false;
			this.stopFlows();
			return;
		}
		const box = this.stage.getBoundingClientRect();
		const W = Math.round(box.width), H = Math.round(box.height);
		if (!box.width || !box.height || !(W > 0) || !(H > 0)) {
			this._laidOut = false;
			this.stopFlows();
			return;
		}
		const vb = '0 0 ' + W + ' ' + H;
		if (this.svg.getAttribute('viewBox') !== vb) {
			this.svg.setAttribute('viewBox', vb);
			this.svg.setAttribute('width', String(W));
			this.svg.setAttribute('height', String(H));
		}
		const rectOf = (el) => {
			const b = el.getBoundingClientRect();
			return { l: b.left - box.left, r: b.right - box.left, t: b.top - box.top, b: b.bottom - box.top, cy: (b.top + b.bottom) / 2 - box.top };
		};
		const list = this.wireList(), seen = Object.create(null), pins = new Map();
		const addPin = (pt, color, active, isHub) => {
			if (!pt) return;
			const pk = Math.round(pt[0]) + ',' + Math.round(pt[1]);
			const prev = pins.get(pk);
			if (!prev) pins.set(pk, { x: pt[0], y: pt[1], color: isHub ? COLORS.accent : color, active: !!active, count: 1 });
			else {
				prev.count++;
				prev.active = prev.active || !!active;
				if (prev.count > 1) prev.color = COLORS.accent;
			}
		};
		list.forEach((w) => {
			seen[w.key] = true;
			let g = this.wireMap[w.key];
			if (!g) {
				const downGroup = svgEl('g', { class: 'cb-topo-fdir is-down' });
				const upGroup = svgEl('g', { class: 'cb-topo-fdir is-up' });
				const fw = svgEl('g', { class: 'cb-topo-fwire' });
				fw.appendChild(downGroup);
				fw.appendChild(upGroup);
				g = this.wireMap[w.key] = {
					base: svgEl('path', { class: 'cb-topo-wire' }),
					fw,
					dirs: {
						down: { group: downGroup, paths: [], anims: [], d: null, rate: 0 },
						up: { group: upGroup, paths: [], anims: [], d: null, rate: 0 }
					},
					dots: [], anims: [], d: null, samples: [], len: 0, tier: 0, start: null, end: null
				};
				this.wireLayer.appendChild(g.base);
				this.beamLayer.appendChild(g.fw);
			}
			const geom = w.extraIdx != null
				? C.topologyWires.extraLine(rectOf(w.from), rectOf(w.to), w.extraIdx)
				: C.topologyWires.curve(rectOf(w.from), rectOf(w.to));
			if (g.d !== geom.d) {
				g.base.setAttribute('d', geom.d);
				g.d = geom.d;
				const rs = C.topologyWires.resample(geom.pts, 8);
				g.samples = rs.pts;
				let exactLen = rs.len;
				if (typeof g.base.getTotalLength === 'function') {
					try {
						const tl = g.base.getTotalLength();
						if (finite(tl) && tl > 0) exactLen = tl;
					}
					catch (e) { /* ignore */ }
				}
				g.len = exactLen;
				g.start = geom.pts.length ? geom.pts[0] : null;
				g.end = geom.pts.length ? geom.pts[geom.pts.length - 1] : null;
			}
			const active = C.topologyWires.flowRate(w.down) > 0 || C.topologyWires.flowRate(w.up) > 0;
			addPin(g.start, w.color, active, w.from === this.nodes.router);
			addPin(g.end, w.color, active, w.to === this.nodes.router);
		});
		Object.keys(this.wireMap).forEach((k) => {
			if (seen[k]) return;
			const g = this.wireMap[k];
			this.clearDots(g);
			if (g.base.parentNode) g.base.parentNode.removeChild(g.base);
			if (g.fw.parentNode) g.fw.parentNode.removeChild(g.fw);
			delete this.wireMap[k];
		});
		const pinSig = Array.from(pins.entries()).map(([k, p]) => k + ':' + p.color + ':' + (p.active ? 1 : 0)).join('|');
		if (pinSig !== this.pinKey) {
			this.pinKey = pinSig;
			while (this.pinLayer.firstChild) this.pinLayer.removeChild(this.pinLayer.firstChild);
			pins.forEach((p) => {
				const c = svgEl('circle', {
					class: 'cb-topo-pin' + (p.active ? ' is-active' : ''),
					cx: f1(p.x),
					cy: f1(p.y),
					r: '2.5'
				});
				c.style.setProperty('--c', p.color);
				this.pinLayer.appendChild(c);
			});
		}
		this._laidOut = true;
		this.paintWireState(list);
	};

	TopologyPanel.prototype.syncDirBeam = function (g, dirKey, bps, isMain, wIdx, still) {
		const ds = g.dirs[dirKey];
		const isUp = dirKey === 'up';
		const rate = C.topologyWires.flowRate(bps);
		if (rate > 0 && !still && g.d && g.len >= 12 && typeof g.base.animate === 'function') {
			const op = C.topologyWires.flowOpacity(bps);
			if (ds.d !== g.d) {
				this.clearDir(ds);
				ds.d = g.d;
				const sp = C.topologyWires.beamSpec(g.len);
				const phase = sp.duration * (((wIdx * 0.37) + (isUp ? 0.5 : 0)) % 1);
				const layers = [
					{ cls: 'cb-topo-beam cb-topo-beam-glow', len: sp.glowLen },
					{ cls: 'cb-topo-beam cb-topo-beam-tail', len: sp.beamLen },
					{ cls: 'cb-topo-beam cb-topo-beam-head', len: sp.headLen }
				];
				layers.forEach((ly) => {
					const p = svgEl('path', {
						class: ly.cls + (isMain ? ' is-main' : ''),
						d: g.d,
						'stroke-dasharray': ly.len + ' ' + Math.max(1, sp.period - ly.len)
					});
					const startOff = isUp ? +(sp.period - (g.len + sp.capPad)).toFixed(2) : (ly.len + sp.capPad);
					const endOff = isUp ? +(startOff + sp.period).toFixed(2) : +(startOff - sp.period).toFixed(2);
					ds.group.appendChild(p);
					const anim = p.animate(
						[{ strokeDashoffset: startOff }, { strokeDashoffset: endOff }],
						{ duration: sp.duration, iterations: Infinity, easing: 'linear' }
					);
					anim.playbackRate = rate;
					anim.currentTime = phase;
					ds.paths.push(p);
					ds.anims.push(anim);
				});
				ds.rate = rate;
			}
			else if (Math.abs(ds.rate - rate) > 0.005) {
				ds.anims.forEach((a) => { a.playbackRate = rate; });
				ds.rate = rate;
			}
			ds.group.style.setProperty('--flow-op', String(op));
			ds.group.classList.add('is-on');
			return true;
		}
		ds.group.classList.remove('is-on');
		this.clearDir(ds);
		return false;
	};

	TopologyPanel.prototype.paintWireState = function (list) {
		if (this._destroyed) return;
		if (!this.nodes || !this.stage.isConnected || !this._laidOut) {
			this.stopFlows();
			return;
		}
		const still = isReducedMotion() || document.hidden;
		(list || this.wireList()).forEach((w, wIdx) => {
			const g = this.wireMap[w.key];
			if (!g) return;
			const active = C.topologyWires.flowRate(w.down) > 0 || C.topologyWires.flowRate(w.up) > 0;
			g.base.setAttribute('class', 'cb-topo-wire' + (w.main ? ' is-main' : '') + (active ? ' is-active' : ''));
			g.base.style.setProperty('--c', w.color);
			const downOn = this.syncDirBeam(g, 'down', w.down, w.main, wIdx, still);
			const upOn = this.syncDirBeam(g, 'up', w.up, w.main, wIdx, still);
			g.dots = g.dirs.down.paths.concat(g.dirs.up.paths);
			g.anims = g.dirs.down.anims.concat(g.dirs.up.anims);
			g.dotsFor = g.dirs.down.d || g.dirs.up.d || null;
			g.tier = (downOn || upOn) ? C.topologyWires.speedTier(w.bps) : 0;
			g.fw.classList.toggle('is-on', downOn || upOn);
		});
	};

	TopologyPanel.prototype.clearDir = function (ds) {
		ds.anims.forEach((a) => { try { a.cancel(); } catch (e) { /* ignore */ } });
		ds.paths.forEach((p) => { if (p.parentNode) p.parentNode.removeChild(p); });
		ds.anims = [];
		ds.paths = [];
		ds.d = null;
		ds.rate = 0;
	};

	TopologyPanel.prototype.clearDots = function (g) {
		if (g.dirs) {
			g.dirs.down.group.classList.remove('is-on');
			g.dirs.up.group.classList.remove('is-on');
			this.clearDir(g.dirs.down);
			this.clearDir(g.dirs.up);
		}
		g.anims = [];
		g.dots = [];
		g.dotsFor = null;
	};

	TopologyPanel.prototype.stopFlows = function () {
		Object.keys(this.wireMap).forEach((k) => {
			const g = this.wireMap[k];
			g.fw.classList.remove('is-on');
			this.clearDots(g);
			g.tier = 0;
		});
	};

	TopologyPanel.prototype.destroy = function () {
		this._destroyed = true;
		this._laidOut = false;
		if (this.wireRaf && typeof window.cancelAnimationFrame === 'function')
			window.cancelAnimationFrame(this.wireRaf);
		this.wireRaf = 0;
		if (this.ro) { this.ro.disconnect(); this.ro = null; }
		if (this._onResize) { window.removeEventListener('resize', this._onResize); this._onResize = null; }
		if (this._onVis) { document.removeEventListener('visibilitychange', this._onVis); this._onVis = null; }
		if (this._rmMq && this._onMotion) {
			if (typeof this._rmMq.removeEventListener === 'function')
				this._rmMq.removeEventListener('change', this._onMotion);
			else if (typeof this._rmMq.removeListener === 'function')
				this._rmMq.removeListener(this._onMotion);
		}
		this._rmMq = null;
		this._onMotion = null;
		this.stopFlows();
	};

	C.TopologyPanel = TopologyPanel;
})(window, document);
