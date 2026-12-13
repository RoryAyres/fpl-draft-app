const urlParams = new URLSearchParams(window.location.search);
const CONFIG = {
    LEAGUE_ID: urlParams.get('league') || 238,
    PROXY_URL: 'https://fpl-draft-app-iota.vercel.app/api/proxy?path=',
    DRAFT_URL: 'https://draft.premierleague.com/'
};

const DOM = {
    cache: {},
    el: (id) => document.getElementById(id)
};

const Utils = {
    getManagerName: (teamInfo) => {
        if (!teamInfo) return '';
        return teamInfo.player_first_name === "Rory" ? "Rory A" : teamInfo.player_first_name;
    },
    extractEventsArray: (events) => {
        if (!events) return [];
        if (Array.isArray(events)) return events;
        if (Array.isArray(events.data)) return events.data;
        return Object.values(events).filter(v => v && typeof v === 'object' && v.id);
    },
    processAutoSubs: (starters, bench, formation) => {
        const hasPlayed = (stats) => stats && (stats.minutes > 0 || stats.yellow_cards > 0 || stats.red_cards > 0);
        const isDefinitelyOut = (p) => (p.fixture.status === 'FT' || p.fixture.status === 'Live') && !hasPlayed(p.stats);

        bench.forEach(sub => {
            if (!hasPlayed(sub.stats)) return; 
            
            const subType = sub.static.element_type;
            
            for (let i = 0; i < starters.length; i++) {
                const starter = starters[i];
                if (starter.isSubbedOut || !isDefinitelyOut(starter)) continue;

                const starterType = starter.static.element_type;

                if (subType === 1 && starterType === 1) {
                    starter.isSubbedOut = true;
                    sub.isSubbedIn = true;
                    break;
                } 
                else if (subType !== 1 && starterType !== 1) {
                    formation[starterType]--;
                    formation[subType]++;

                    if (formation[2] >= 3 && formation[4] >= 1) {
                        starter.isSubbedOut = true;
                        sub.isSubbedIn = true;
                        break;
                    } else {
                        formation[starterType]++;
                        formation[subType]--;
                    }
                }
            }
        });
    },
    getPlayableCounts: (teamData) => {
        if (!teamData || !teamData.starters) {
            return { played: 0, remaining: 0 };
        }

        const starters = teamData.starters || [];
        const bench = teamData.bench || [];

        // Effective XI = starters not subbed out + bench players subbed in (capped at 11)
        const effectiveXI = [
            ...starters.filter(p => !p.isSubbedOut),
            ...bench.filter(p => p.isSubbedIn)
        ].slice(0, 11);

        // Players in effective XI whose fixture is still Live or not yet started can still change score
        let remaining = effectiveXI.filter(p => p.fixture?.status !== 'FT').length;

        // If any starter is marked subbed out or finished FT with 0 minutes and no sub has entered yet,
        // an eligible un-finished bench player could still come on
        const hasOpenSlot = starters.some(p => p.isSubbedOut || (p.fixture?.status === 'FT' && !(p.stats?.minutes > 0)));
        if (hasOpenSlot && remaining < 11) {
            const extraBenchPotential = bench.filter(b =>
                !b.isSubbedIn &&
                b.fixture?.status !== 'FT' &&
                (b.stats?.minutes || 0) === 0
            ).length;
            remaining = Math.min(11, remaining + extraBenchPotential);
        }

        remaining = Math.min(11, Math.max(0, remaining));
        const played = Math.min(11, Math.max(0, 11 - remaining));

        return { played, remaining };
    }
};

const State = {
    isUsingMockData: false,
    appPhase: 'INACTIVE',
    targetEvent: null, 
    activeTab: '', 
    bootstrapStatic: null,
    leagueDetails: null,
    transactions: null,
    trades: null,
    currentGW: null, 
    liveScores: null,
    plFixtures: [],
    entries: {}, 
    teamEvents: {}, 
    teamsData: {},
    timerIntervals: [], 
    
    getStaticPlayer: (id) => {
        if (!State.bootstrapStatic || !State.bootstrapStatic.elements) return {};
        return State.bootstrapStatic.elements.find(e => e.id === id) || {};
    },
    getLiveStats: (id) => State.liveScores?.elements[id]?.stats || {},
    getLivePoints: (id) => State.liveScores?.elements[id]?.stats?.total_points || 0,
    getLiveMinutes: (id) => State.liveScores?.elements[id]?.stats?.minutes || 0,

    updateLivePoints: (entryId, totalPoints) => {
        if (State.entries[entryId]) {
            State.entries[entryId].livePoints = totalPoints;
        }
    },

    getTeamForm: (entryId) => {
        if (!State.leagueDetails || !State.leagueDetails.matches) return [];
        const pastMatches = State.leagueDetails.matches
            .filter(m => (m.league_entry_1 === entryId || m.league_entry_2 === entryId) && m.event < State.currentGW && m.league_entry_1_points !== null)
            .sort((a, b) => b.event - a.event)
            .slice(0, 5)
            .reverse(); 

        return pastMatches.map(m => {
            const isTeam1 = m.league_entry_1 === entryId;
            const myPts = isTeam1 ? m.league_entry_1_points : m.league_entry_2_points;
            const oppPts = isTeam1 ? m.league_entry_2_points : m.league_entry_1_points;
            if (myPts > oppPts) return 'W';
            if (myPts < oppPts) return 'L';
            return 'D';
        });
    },

    getLastGwScore: (entryId) => {
        if (!State.leagueDetails || !State.leagueDetails.matches) return '-';
        const lastMatch = State.leagueDetails.matches.find(m => (m.league_entry_1 === entryId || m.league_entry_2 === entryId) && m.event === State.currentGW - 1);
        if (!lastMatch) return '-';
        return lastMatch.league_entry_1 === entryId ? lastMatch.league_entry_1_points : lastMatch.league_entry_2_points;
    },

    calculateLiveTeamData: (picks) => {
        if (!picks || !Array.isArray(picks)) return { totalPoints: 0, starters: [], bench: [] };
        
        let enrichedPicks = picks.map(p => {
            const staticData = State.getStaticPlayer(p.element);
            return {
                ...p,
                static: staticData,
                stats: State.getLiveStats(p.element),
                fixture: Render.getFixtureStatus(staticData.team),
                isSubbedIn: false,
                isSubbedOut: false
            };
        });
        
        let starters = enrichedPicks.filter(p => p.position <= 11).sort((a,b) => a.static.element_type - b.static.element_type);
        let bench = enrichedPicks.filter(p => p.position > 11).sort((a, b) => a.position - b.position);

        let formation = { 1: 0, 2: 0, 3: 0, 4: 0 };
        starters.forEach(p => formation[p.static.element_type]++);

        Utils.processAutoSubs(starters, bench, formation);

        let totalPoints = 0;
        starters.forEach(p => { if (!p.isSubbedOut) totalPoints += (p.stats?.total_points || 0); });
        bench.forEach(p => { if (p.isSubbedIn) totalPoints += (p.stats?.total_points || 0); });

        return { totalPoints, starters, bench };
    }
};

const UI = {
    showLoading: (text, subtext = '') => {
        DOM.el('loading-overlay').classList.remove('hidden');
        if (text) DOM.el('loading-text').innerText = text;
        DOM.el('loading-subtext').innerText = subtext;
    },
    hideLoading: () => DOM.el('loading-overlay').classList.add('hidden'),
    showError: (msg) => {
        DOM.el('error-text').innerText = msg;
        DOM.el('error-message').classList.remove('hidden');
    },
    syncHeaderLinks: () => {
        const leagueLinkEl = DOM.el('league-name-display');
        if (leagueLinkEl) {
            leagueLinkEl.innerText = State.leagueDetails?.league?.name || 'League';
            leagueLinkEl.href = CONFIG.DRAFT_URL;
        }
        const headerGwEl = DOM.el('header-gw-status');
        if (headerGwEl && State.currentGW) {
            headerGwEl.innerText = `GW ${State.currentGW}`;
            headerGwEl.href = CONFIG.DRAFT_URL;
            headerGwEl.className = `border-l border-gray-700 pl-1.5 font-bold hover:underline ${State.appPhase === 'ACTIVE' ? 'text-emerald-400' : 'text-gray-400'}`;
            headerGwEl.classList.remove('hidden');
        }
    },
    buildNavigation: () => {
        const nav = DOM.el('nav-tabs');
        if (State.appPhase === 'ACTIVE') {
            nav.innerHTML = `
                <button onclick="UI.switchTab('pl-fixtures')" id="tab-pl-fixtures" class="whitespace-nowrap py-2.5 px-4 text-xs font-semibold text-gray-400 tracking-wide transition-colors hover:text-gray-200">PL Fixtures</button>
                <button onclick="UI.switchTab('fixtures')" id="tab-fixtures" class="whitespace-nowrap py-2.5 px-4 text-xs font-semibold text-gray-400 tracking-wide transition-colors hover:text-gray-200">H2H Matches</button>
                <button onclick="UI.switchTab('table')" id="tab-table" class="whitespace-nowrap py-2.5 px-4 text-xs font-semibold text-gray-400 tracking-wide transition-colors hover:text-gray-200">Live Table</button>
                <button onclick="UI.switchTab('info')" id="tab-info" class="whitespace-nowrap py-2.5 px-4 text-xs font-semibold text-gray-400 tracking-wide transition-colors hover:text-gray-200">ℹ️</button>
            `;
            if (State.activeTab === '' || State.activeTab === 'hub') UI.switchTab('fixtures');
            else UI.switchTab(State.activeTab);
        } else {
            nav.innerHTML = `
                <button onclick="UI.switchTab('hub')" id="tab-hub" class="whitespace-nowrap py-2.5 px-4 text-xs font-semibold text-gray-400 tracking-wide transition-colors hover:text-gray-200">Hub</button>
                <button onclick="UI.switchTab('fixtures')" id="tab-fixtures" class="whitespace-nowrap py-2.5 px-4 text-xs font-semibold text-gray-400 tracking-wide transition-colors hover:text-gray-200">Upcoming H2H</button>
                <button onclick="UI.switchTab('table')" id="tab-table" class="whitespace-nowrap py-2.5 px-4 text-xs font-semibold text-gray-400 tracking-wide transition-colors hover:text-gray-200">Table</button>
                <button onclick="UI.switchTab('info')" id="tab-info" class="whitespace-nowrap py-2.5 px-4 text-xs font-semibold text-gray-400 tracking-wide transition-colors hover:text-gray-200">ℹ️</button>
            `;
            if (State.activeTab === '' || State.activeTab === 'pl-fixtures') UI.switchTab('hub');
            else UI.switchTab(State.activeTab);
        }
    },
    switchTab: (tabId) => {
        State.activeTab = tabId;
        document.querySelectorAll('.tab-content').forEach(el => el.classList.add('hidden'));
        
        DOM.el('nav-tabs').querySelectorAll('button').forEach(el => {
            el.classList.remove('active-tab', 'text-emerald-400');
            el.classList.add('text-gray-400');
        });
        
        const contentEl = DOM.el(`content-${tabId}`);
        if(contentEl) contentEl.classList.remove('hidden');
        
        const activeBtn = document.getElementById(`tab-${tabId}`);
        if(activeBtn) {
            activeBtn.classList.add('active-tab', 'text-emerald-400');
            activeBtn.classList.remove('text-gray-400');
        }

        const infoContent = DOM.el('content-info');
        if (infoContent) {
            if (State.appPhase === 'INACTIVE') {
                infoContent.innerHTML = `
                    <div class="bg-gray-800/90 rounded-xl shadow-lg border border-gray-700/60 p-4">
                        <h3 class="text-xs text-gray-400 uppercase font-bold tracking-wider mb-2">App Info</h3>
                        <p class="text-xs text-gray-400 leading-relaxed">Gameweek preparation is underway. Check back after the deadline passes for live H2H scoring, auto-subs, and live standings.</p>
                    </div>`;
            } else {
                infoContent.innerHTML = `
                    <div class="bg-gray-800/90 rounded-xl shadow-lg border border-gray-700/60 p-4">
                        <h3 class="text-xs text-gray-400 uppercase font-bold tracking-wider mb-3">Stat Emoji Key</h3>
                        <div class="grid grid-cols-2 gap-y-3 gap-x-2 text-xs text-gray-300 font-medium">
                            <div class="flex items-center"><span class="w-6 text-center inline-block mr-1">⚽</span> Goals Scored</div>
                            <div class="flex items-center"><span class="w-6 text-center inline-block mr-1">👟</span> Assists</div>
                            <div class="flex items-center"><span class="w-6 text-center inline-block mr-1">🛡️</span> Clean Sheets</div>
                            <div class="flex items-center"><span class="w-6 text-center inline-block mr-1">🧤</span> Saves (3) / Pen Saved</div>
                            <div class="flex items-center"><span class="w-6 text-center inline-block mr-1">🧱</span> Defcons (Threshold Hit)</div>
                            <div class="flex items-center"><span class="w-6 text-center inline-block mr-1">🟨</span> Yellow Cards</div>
                            <div class="flex items-center"><span class="w-6 text-center inline-block mr-1">🟥</span> Red Cards</div>
                            <div class="flex items-center"><span class="w-6 text-center inline-block mr-1">❌</span> Pen Missed</div>
                            <div class="flex items-center"><span class="w-6 text-center inline-block mr-1">⚠️</span> Own Goals</div>
                            <div class="flex items-center"><span class="w-6 text-center inline-block mr-1">✨</span> Bonus Points</div>
                        </div>
                    </div>
                    <div class="bg-gray-800/90 rounded-xl shadow-lg border border-gray-700/60 p-4">
                        <h3 class="text-xs text-gray-400 uppercase font-bold tracking-wider mb-2">App Info</h3>
                        <p class="text-xs text-gray-400 leading-relaxed">
                            This application calculates live Head-to-Head scores dynamically using official FPL match data. During ongoing matches, automatic substitutions are instantly evaluated and provisionally applied if a starting player finishes their fixture with 0 minutes played.
                        </p>
                    </div>`;
            }
        }

        Render.currentTab();
    },
    startCountdown: (dateObj, elementId) => {
        const el = document.getElementById(elementId);
        if (!el) return;

        const updateTimer = () => {
            const diff = dateObj.getTime() - new Date().getTime();
            if (diff <= 0) {
                el.innerText = "Passed";
                return;
            }
            const d = Math.floor(diff / (1000 * 60 * 60 * 24));
            const h = Math.floor((diff / (1000 * 60 * 60)) % 24);
            const m = Math.floor((diff / 1000 / 60) % 60);
            const s = Math.floor((diff / 1000) % 60);
            el.innerText = `${d}d ${h}h ${m}m ${s}s`;
        };
        
        updateTimer();
        const interval = setInterval(updateTimer, 1000);
        State.timerIntervals.push(interval);
    },
    clearCountdowns: () => {
        State.timerIntervals.forEach(clearInterval);
        State.timerIntervals = [];
    },
    getPosClass: (posId) => {
        const map = { 1: 'bg-amber-900/50 text-amber-300 border-amber-700/50', 2: 'bg-blue-900/50 text-blue-300 border-blue-700/50', 3: 'bg-emerald-900/50 text-emerald-300 border-emerald-700/50', 4: 'bg-rose-900/50 text-rose-300 border-rose-700/50' };
        return map[posId] || 'bg-gray-800 text-gray-300 border-gray-700';
    },
    getPosName: (posId) => ({ 1: 'GKP', 2: 'DEF', 3: 'MID', 4: 'FWD' }[posId] || 'UNK'),
    
    renderFormSquares: (formArray, alignRight = false) => {
        if (!formArray || formArray.length === 0) return '';
        const justify = alignRight ? 'justify-end' : '';
        return `<div class="flex space-x-0.5 mt-0.5 ${justify}">` + formArray.map(res => {
            const color = res === 'W' ? 'bg-emerald-500' : (res === 'L' ? 'bg-rose-500' : 'bg-gray-500');
            return `<span class="w-1.5 h-1.5 rounded-sm ${color}" title="${res}"></span>`;
        }).join('') + `</div>`;
    },

    formatStatBadges: (stats, elementType) => {
        if (!stats) return '';
        
        const defcons = stats.defensive_contributions || stats.defensive_contribution || 0; 
        const defconThreshold = (elementType === 2 || elementType === 1) ? 10 : ((elementType === 3 || elementType === 4) ? 12 : 999);
        
        const badgeMap = [
            { emoji: '⚽', count: stats.goals_scored || 0 },
            { emoji: '👟', count: stats.assists || 0 },
            { emoji: '🛡️', count: elementType === 4 ? 0 : (stats.clean_sheets || 0) },
            { emoji: '🙅🏻', count: stats.penalties_saved || 0 },
            { emoji: '🧤', count: (stats.saves || 0) >= 3 ? 1 : 0 },
            { emoji: '🧱', count: defcons >= defconThreshold ? 1 : 0 },
            { emoji: '🟨', count: stats.yellow_cards || 0 },
            { emoji: '🟥', count: stats.red_cards || 0 },
            { emoji: '❌', count: stats.penalties_missed || 0 },
            { emoji: '⚠️', count: stats.own_goals || 0 },
            { emoji: '✨', count: (stats.bonus || 0) > 0 ? 1 : 0 }
        ];

        const badges = badgeMap.flatMap(b => Array(b.count).fill(b.emoji));
        return badges.length > 0 ? `<span class="inline-flex items-center space-x-0.5 mx-1 text-[11px]">${badges.join('')}</span>` : '';
    }
};

const API = {
    fetchVercelProxy: async (endpoint, bypassCache = false) => {
        if (endpoint === 'bootstrap-static' && !bypassCache) {
            const cachedData = sessionStorage.getItem('fpl_bootstrap');
            if (cachedData) return JSON.parse(cachedData);
        }

        const timestamp = bypassCache ? `&_t=${Date.now()}` : '';
        const fetchUrl = `${CONFIG.PROXY_URL}${encodeURI(endpoint)}${timestamp}`;

        const fetchWithRetry = async (url, retries = 2, delay = 500) => {
            for (let i = 0; i <= retries; i++) {
                try {
                    const response = await fetch(url);
                    if (!response.ok) throw new Error(`Status ${response.status}`);
                    return await response.json();
                } catch (e) {
                    if (i === retries) throw e;
                    await new Promise(res => setTimeout(res, delay * Math.pow(2, i))); 
                }
            }
        };

        const data = await fetchWithRetry(fetchUrl);

        if (endpoint === 'bootstrap-static' && !bypassCache) {
            try { sessionStorage.setItem('fpl_bootstrap', JSON.stringify(data)); } 
            catch (e) { console.warn('Session storage quota exceeded'); }
        }

        return data;
    },
    
refreshData: async (manual = false) => {
        const icon = DOM.el('refresh-icon');
        try {
            if (manual && icon) icon.classList.add('animate-spin');

            State.bootstrapStatic = await API.fetchVercelProxy('bootstrap-static', true);
            if (State.bootstrapStatic?.teams) {
                State.bootstrapStatic.teams.forEach(t => State.teamsData[t.id] = t);
            }

            const eventsList = Utils.extractEventsArray(State.bootstrapStatic?.events);
            let targetEvent = eventsList.find(e => e.is_current) || eventsList.find(e => e.is_next) || eventsList[0];
            const now = new Date();
            let phaseChanged = false;

            if (targetEvent) {
                const deadline = targetEvent.deadline_time ? new Date(targetEvent.deadline_time) : null;
                if (deadline && now >= deadline && !targetEvent.finished) {
                    if (State.appPhase !== 'ACTIVE') phaseChanged = true;
                    State.appPhase = 'ACTIVE';
                    DOM.el('live-indicator')?.classList.remove('hidden');
                } else {
                    if (State.appPhase !== 'INACTIVE') phaseChanged = true;
                    State.appPhase = 'INACTIVE';
                    DOM.el('live-indicator')?.classList.add('hidden');
                    if (targetEvent.finished) {
                        targetEvent = eventsList.find(e => e.id === targetEvent.id + 1) || targetEvent;
                    }
                }
                State.currentGW = targetEvent.id;
                State.targetEvent = targetEvent;
            }

            if (phaseChanged) {
                UI.buildNavigation();
            }

            State.leagueDetails = await API.fetchVercelProxy(`league/${CONFIG.LEAGUE_ID}/details`, true);
            if (State.leagueDetails?.league_entries) {
                State.leagueDetails.league_entries.forEach(entry => {
                    const existingLive = State.entries[entry.id]?.livePoints || 0;
                    State.entries[entry.id] = { ...entry, livePoints: existingLive };
                });
            }

            if (State.appPhase === 'INACTIVE') {
                try {
                    State.transactions = await API.fetchVercelProxy(`draft/league/${CONFIG.LEAGUE_ID}/transactions`, true);
                    State.trades = await API.fetchVercelProxy(`draft/league/${CONFIG.LEAGUE_ID}/trades`, true);
                } catch (err) {
                    console.warn("Could not fetch transactions or trades", err);
                }
            }

            if (State.appPhase === 'ACTIVE') {
                State.liveScores = await API.fetchVercelProxy(`event/${State.currentGW}/live`, true);
                State.plFixtures = await API.fetchVercelProxy(`fixtures/?event=${State.currentGW}`, true);

                const teamFetchPromises = (State.leagueDetails?.league_entries || []).map(async (entry) => {
                    try {
                        const teamData = await API.fetchVercelProxy(`entry/${entry.entry_id}/event/${State.currentGW}`, true);
                        State.teamEvents[entry.entry_id] = teamData;
                    } catch (err) {
                        console.warn(`Failed to fetch lineup for entry ${entry.entry_id}:`, err);
                    }
                });

                await Promise.all(teamFetchPromises);

                (State.leagueDetails?.league_entries || []).forEach(entry => {
                    const lineup = State.teamEvents[entry.entry_id];
                    let total = 0;
                    if (lineup && lineup.picks) {
                        const processedTeam = State.calculateLiveTeamData(lineup.picks);
                        total = processedTeam.totalPoints;
                    }
                    State.updateLivePoints(entry.id, total);
                });
            }

            State.isUsingMockData = false;
            DOM.el('mock-indicator')?.classList.add('hidden');
            DOM.el('error-message')?.classList.add('hidden');
            UI.syncHeaderLinks();
            Render.currentTab();
        } catch (e) {
            console.error("Refresh failed:", e);
            if (manual) {
                UI.showError(`Refresh failed: ${e.message}`);
            }
        } finally {
            if (manual && icon) {
                setTimeout(() => icon.classList.remove('animate-spin'), 400);
            }
        }
    },
        
    init: async () => {
        try {
            UI.showLoading('Connecting to Premier League API...', `Loading League ID: ${CONFIG.LEAGUE_ID}`);
            
            try {
                State.bootstrapStatic = await API.fetchVercelProxy('bootstrap-static');
                
                const eventsData = Utils.extractEventsArray(State.bootstrapStatic?.events);
                const currentGwId = (typeof State.bootstrapStatic?.events?.current === 'number')
                    ? State.bootstrapStatic.events.current
                    : (eventsData.find(e => e.is_current)?.id || eventsData.find(e => e.is_next)?.id || 1);
                
                let targetEvent = eventsData.find(e => e.id === currentGwId) || eventsData[0];
                const now = new Date();

                if (targetEvent && targetEvent.deadline_time) {
                    const deadline = new Date(targetEvent.deadline_time);
                    
                    if (now >= deadline && !targetEvent.finished) {
                        State.appPhase = 'ACTIVE';
                        DOM.el('live-indicator')?.classList.remove('hidden');
                    } else {
                        State.appPhase = 'INACTIVE';
                        if (targetEvent.finished) {
                            targetEvent = eventsData.find(e => e.id === currentGwId + 1) || targetEvent;
                        }
                    }
                    State.currentGW = targetEvent.id;
                    State.targetEvent = targetEvent;
                } else {
                    State.appPhase = 'INACTIVE';
                    State.currentGW = currentGwId;
                }

                State.leagueDetails = await API.fetchVercelProxy(`league/${CONFIG.LEAGUE_ID}/details`);

                try {
                    State.transactions = await API.fetchVercelProxy(`draft/league/${CONFIG.LEAGUE_ID}/transactions`);
                    State.trades = await API.fetchVercelProxy(`draft/league/${CONFIG.LEAGUE_ID}/trades`);
                } catch(err) {
                    console.warn("Could not fetch transactions or trades", err);
                }

                if (State.appPhase === 'ACTIVE') {
                    State.liveScores = await API.fetchVercelProxy(`event/${State.currentGW}/live`);
                    State.plFixtures = await API.fetchVercelProxy(`fixtures/?event=${State.currentGW}`);

                    const teamFetchPromises = (State.leagueDetails?.league_entries || []).map(async (entry) => {
                        try {
                            const teamData = await API.fetchVercelProxy(`entry/${entry.entry_id}/event/${State.currentGW}`); 
                            State.teamEvents[entry.entry_id] = teamData;
                        } catch (err) {
                            console.warn(`Failed to fetch lineup for entry ${entry.entry_id}:`, err);
                        }
                    });

                    await Promise.all(teamFetchPromises);
                }

            } catch (proxyError) {
                console.error("[FRONTEND] API Fetch Error:", proxyError);
                UI.showError(`Error Fetching Data: ${proxyError.message}`);
                await new Promise(r => setTimeout(r, 3000)); 
                
                State.isUsingMockData = true;
                UI.showLoading('Loading Mock Data...', 'Previewing UI without live connection.');
                DOM.el('mock-indicator')?.classList.remove('hidden');
                
                State.bootstrapStatic = MockData.getBootstrap();
                State.leagueDetails = MockData.getLeague();
                State.appPhase = 'ACTIVE';
                State.currentGW = 1;
                State.plFixtures = MockData.getPLFixtures();
                State.liveScores = MockData.getLiveScores();
                
                State.leagueDetails.league_entries.forEach(entry => {
                    State.teamEvents[entry.entry_id] = MockData.getTeamEvent(entry.entry_id);
                });
            }

            if (State.bootstrapStatic?.teams) {
                State.bootstrapStatic.teams.forEach(t => State.teamsData[t.id] = t);
            }
            
            if (State.leagueDetails && State.leagueDetails.league_entries) {
                State.leagueDetails.league_entries.forEach(entry => {
                    State.entries[entry.id] = { ...entry, livePoints: 0 };
                });
            }

            UI.syncHeaderLinks();

            if (State.appPhase === 'ACTIVE' && State.leagueDetails && State.leagueDetails.league_entries) {
                State.leagueDetails.league_entries.forEach(entry => {
                    const lineup = State.teamEvents[entry.entry_id];
                    let total = 0;
                    if(lineup && lineup.picks) {
                        const processedTeam = State.calculateLiveTeamData(lineup.picks);
                        total = processedTeam.totalPoints;
                    }
                    State.updateLivePoints(entry.id, total);
                });
            }

            UI.hideLoading();
            UI.buildNavigation();
            
            const currentUrl = new URL(window.location.href);
            currentUrl.searchParams.set('league', CONFIG.LEAGUE_ID);
            window.history.replaceState({}, '', currentUrl);
            
        } catch (error) {
            UI.showError("Critical initialisation error: " + error.message);
            console.error(error);
        }
    }
};

const Render = {
    currentTab: () => {
        if (!State.leagueDetails) return;
        
        if (State.activeTab === 'hub' && State.appPhase === 'INACTIVE') {
            Render.hub();
        } else if (State.activeTab === 'fixtures') {
            Render.fixtures();
        } else if (State.activeTab === 'pl-fixtures') {
            Render.plFixtures();
        } else if (State.activeTab === 'table') {
            Render.table();
        } 
    },

    hub: () => {
        UI.clearCountdowns();
        const hubContainer = document.getElementById('content-hub');
        
        if (!State.targetEvent || !State.targetEvent.deadline_time) {
            hubContainer.innerHTML = `<div class="text-center p-4 text-xs text-gray-400 bg-gray-800 rounded-xl border border-gray-700">No upcoming events scheduled.</div>`;
            return;
        }

        const gwDeadlineDate = new Date(State.targetEvent.deadline_time);
        const waiverDeadlineDate = State.targetEvent.waivers_time 
            ? new Date(State.targetEvent.waivers_time) 
            : new Date(gwDeadlineDate.getTime() - (24 * 60 * 60 * 1000));
            
        const now = new Date();
        const hasWaiverPassed = now >= waiverDeadlineDate;

        let txData = State.transactions?.transactions || (Array.isArray(State.transactions) ? State.transactions : []);
        
        const tradesData = State.trades?.trades || (Array.isArray(State.trades) ? State.trades : []);
        const acceptedTrades = tradesData.filter(t => t.event === State.targetEvent.id && (t.state === 'a' || t.result === 'a'));
        const mappedTrades = [];
        
        acceptedTrades.forEach(t => {
            const tradeItems = t.tradeitem_set || t.trade_items || [];
            const entryOffer = t.offered_entry || t.league_entry_1;
            const entryReceive = t.received_entry || t.league_entry_2;

            tradeItems.forEach(ti => {
                if (entryOffer) {
                    mappedTrades.push({ event: t.event, result: 'a', kind: 't', entry: entryOffer, element_in: ti.element_in, element_out: ti.element_out, added_time: t.added_time, index: -1 });
                }
                if (entryReceive) {
                    mappedTrades.push({ event: t.event, result: 'a', kind: 't', entry: entryReceive, element_in: ti.element_out, element_out: ti.element_in, added_time: t.added_time, index: -1 });
                }
            });
        });

        const allGwTransactions = [...mappedTrades, ...txData]
            .filter(t => t.event === State.targetEvent.id && t.result === 'a')
            .sort((a, b) => {
                if (a.kind === 't' && b.kind !== 't') return -1;
                if (a.kind !== 't' && b.kind === 't') return 1;
                const indexA = a.index !== undefined && a.index !== null ? a.index : 99999;
                const indexB = b.index !== undefined && b.index !== null ? b.index : 99999;
                if (indexA !== indexB) return indexA - indexB;
                return new Date(a.added_time) - new Date(b.added_time);
            });

        const visibleTransactions = hasWaiverPassed ? allGwTransactions : allGwTransactions.filter(t => t.kind === 't');

        let transactionsHtml = '';
        if (visibleTransactions.length > 0) {
            transactionsHtml = `
            <div class="mt-4">
                <h3 class="text-[10px] text-gray-400 uppercase font-bold tracking-wider mb-2 px-1">Processed Transactions</h3>
                <div class="bg-gray-800/90 rounded-xl shadow-lg border border-gray-700/60 overflow-hidden divide-y divide-gray-700/40">`;
            
            visibleTransactions.forEach(t => {
                const team = State.entries[t.entry] || Object.values(State.entries).find(e => e.entry_id === t.entry || e.id === t.entry);
                const fName = team?.player_first_name === "Rory" ? "Rory A" : team?.player_first_name || '';

                const playerIn = State.getStaticPlayer(t.element_in);
                const playerOut = State.getStaticPlayer(t.element_out);
                
                const inTeam = State.teamsData[playerIn.team]?.short_name || 'UNK';
                const inPos = UI.getPosName(playerIn.element_type);
                const outTeam = State.teamsData[playerOut.team]?.short_name || 'UNK';
                const outPos = UI.getPosName(playerOut.element_type);
                
                let kindBadge = t.kind === 'w' 
                    ? `<span class="bg-purple-900/50 text-purple-300 border border-purple-700/50 text-[8px] font-bold px-1.5 py-0.5 rounded ml-2 uppercase" title="Waiver">W</span>`
                    : t.kind === 'f' 
                        ? `<span class="bg-amber-900/50 text-amber-300 border border-amber-700/50 text-[8px] font-bold px-1.5 py-0.5 rounded ml-2 uppercase" title="Free Agent">FA</span>`
                        : `<span class="bg-blue-900/50 text-blue-300 border border-blue-700/50 text-[8px] font-bold px-1.5 py-0.5 rounded ml-2 uppercase" title="Trade">T</span>`;

                transactionsHtml += `
                <div class="p-3 flex items-center justify-between text-xs hover:bg-gray-750 transition-colors">
                    <div class="w-1/3 flex flex-col justify-center pr-2">
                        <div class="flex items-center">
                            <span class="font-bold text-gray-200 truncate">${team?.entry_name || 'Unknown'}</span>
                            ${kindBadge}
                        </div>
                        <div class="text-[10px] text-gray-400 mt-0.5 truncate">${fName}</div>
                    </div>
                    <div class="flex flex-col flex-1 pl-3 border-l border-gray-700/50 min-w-0">
                        <div class="flex items-center text-gray-200 font-semibold truncate">
                            <span class="text-[10px] mr-1.5" title="In">🟢</span>
                            <span class="truncate">[${inPos}] ${playerIn.web_name || 'Unknown'} <span class="font-normal text-gray-400">(${inTeam})</span></span>
                        </div>
                        <div class="flex items-center text-gray-400 font-semibold truncate mt-1">
                            <span class="text-[10px] mr-1.5" title="Out">🔴</span>
                            <span class="truncate">[${outPos}] ${playerOut.web_name || 'Unknown'} <span class="font-normal text-gray-500">(${outTeam})</span></span>
                        </div>
                    </div>
                </div>`;
            });
            
            transactionsHtml += `</div></div>`;
        } else if (hasWaiverPassed) {
            transactionsHtml = `<div class="mt-4 text-center text-xs text-gray-500 p-4 bg-gray-800/50 rounded-xl border border-gray-700/50">No successful transactions processed yet.</div>`;
        }

        let waiverHtml = '';
        if (!hasWaiverPassed) {
            waiverHtml = `
            <div class="bg-gray-800/90 rounded-xl shadow-lg border border-gray-700/60 overflow-hidden p-4 text-center">
                <h3 class="text-xs text-gray-400 uppercase font-bold tracking-wider mb-2">Waiver Deadline</h3>
                <div id="waiver-timer" class="text-2xl font-extrabold text-emerald-400 font-mono tracking-tight">--d --h --m --s</div>
                <div class="text-sm font-medium text-gray-400 mt-1">${waiverDeadlineDate.toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute:'2-digit' })}</div>
            </div>`;
        } else {
            waiverHtml = `
            <div class="bg-gray-800/90 rounded-xl shadow-lg border border-gray-700/60 overflow-hidden p-3 flex justify-between items-center">
                <h3 class="text-xs text-gray-400 uppercase font-bold tracking-wider">Waiver Deadline</h3>
                <span class="text-xs font-bold text-gray-500 uppercase tracking-wider">Passed</span>
            </div>`;
        }

        hubContainer.innerHTML = `
            ${waiverHtml}
            ${transactionsHtml}

            <div class="bg-gray-800/90 rounded-xl shadow-lg border border-gray-700/60 overflow-hidden p-4 text-center mt-4">
                <h3 class="text-xs text-gray-400 uppercase font-bold tracking-wider mb-2">Team Selection Deadline</h3>
                <div id="gw-timer" class="text-2xl font-extrabold text-blue-400 font-mono tracking-tight">--d --h --m --s</div>
                <div class="text-sm font-medium text-gray-400 mt-1">${gwDeadlineDate.toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute:'2-digit' })}</div>
            </div>

            <div class="grid grid-cols-2 gap-3 pt-2">
                <a href="https://draft.premierleague.com/team/transactions" target="_blank" rel="noopener" class="bg-emerald-900/40 hover:bg-emerald-800/60 border border-emerald-700/50 rounded-lg p-3 flex flex-col items-center justify-center transition-colors">
                    <svg class="w-6 h-6 text-emerald-400 mb-1" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8 7h12m0 0l-4-4m4 4l-4 4m0 6H4m0 0l4 4m-4-4l4-4"></path></svg>
                    <span class="text-xs font-semibold text-emerald-200">Transactions</span>
                </a>
                <a href="https://draft.premierleague.com/team/my" target="_blank" rel="noopener" class="bg-blue-900/40 hover:bg-blue-800/60 border border-blue-700/50 rounded-lg p-3 flex flex-col items-center justify-center transition-colors">
                    <svg class="w-6 h-6 text-blue-400 mb-1" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0zm6 3a2 2 0 11-4 0 2 2 0 014 0zM7 10a2 2 0 11-4 0 2 2 0 014 0z"></path></svg>
                    <span class="text-xs font-semibold text-blue-200">My Team</span>
                </a>
            </div>
        `;

        if (!hasWaiverPassed) UI.startCountdown(waiverDeadlineDate, 'waiver-timer');
        UI.startCountdown(gwDeadlineDate, 'gw-timer');
    },
    
    getFixtureStatus: (teamId) => {
        const fixture = State.plFixtures.find(f => f.team_h === teamId || f.team_a === teamId);
        if (!fixture) return { opponent: 'Blank', status: '', isHome: null, colorClass: 'hidden' };
        const isHome = fixture.team_h === teamId;
        const oppTeam = State.teamsData[isHome ? fixture.team_a : fixture.team_h];
        const opponentName = oppTeam ? oppTeam.short_name : 'UNK';
        
        let status = '', colorClass = 'hidden';
        // Only mark FT when match is finished or provisionally finished (not merely at 90' in stoppage time)
        if (fixture.finished || fixture.finished_provisional) { 
            status = 'FT'; colorClass = 'text-gray-400 bg-gray-800/80 border-gray-700'; 
        } 
        else if (fixture.started) { 
            status = 'Live'; colorClass = 'text-emerald-400 bg-emerald-950/80 border-emerald-700/60 animate-pulse'; 
        }
        return { opponent: opponentName, isHome, status, colorClass };
    },

    fixtures: () => {
        const listEl = DOM.el('fixtures-list');
        const h2hMatches = State.leagueDetails.matches ? State.leagueDetails.matches.filter(m => m.event == State.currentGW) : [];

        if (h2hMatches.length === 0) {
            listEl.innerHTML = '<div class="text-center p-4 text-xs text-gray-400 bg-gray-800 rounded-xl border border-gray-700">No H2H fixtures found for this gameweek.</div>';
            return;
        }

        let compiledHtml = ''; 

        h2hMatches.forEach((match, idx) => {
            const t1 = State.entries[match.league_entry_1 || match.entry_1_entry];
            const t2 = State.entries[match.league_entry_2 || match.entry_2_entry];
            
            if (!t1 || !t2) return;
            
            const t1Name = Utils.getManagerName(t1);
            const t2Name = Utils.getManagerName(t2);

            const isInactive = State.appPhase === 'INACTIVE';
            const pts1 = isInactive ? '-' : t1.livePoints;
            const pts2 = isInactive ? '-' : t2.livePoints;
            const hl1 = (!isInactive && t1.livePoints > t2.livePoints) ? 'text-emerald-400' : 'text-gray-200';
            const hl2 = (!isInactive && t2.livePoints > t1.livePoints) ? 'text-emerald-400' : 'text-gray-200';

            const t1PrevScore = State.getLastGwScore(t1.id);
            const t2PrevScore = State.getLastGwScore(t2.id);
            
            const t1FormHtml = isInactive ? UI.renderFormSquares(State.getTeamForm(t1.id)) : '';
            const t2FormHtml = isInactive ? UI.renderFormSquares(State.getTeamForm(t2.id), true) : '';

            let t1CounterHtml = '';
            let t2CounterHtml = '';

            let detailsHtml = '<div class="p-3 text-center text-xs text-gray-500">Live lineups are not available until after the deadline passes.</div>';
            
            if (isInactive) {
                let encountersHtml = '';
                if (State.leagueDetails.matches) {
                    const pastEncounters = State.leagueDetails.matches.filter(m => 
                        m.event < State.currentGW && 
                        m.league_entry_1_points !== null &&
                        ((m.league_entry_1 === t1.id && m.league_entry_2 === t2.id) || 
                         (m.league_entry_1 === t2.id && m.league_entry_2 === t1.id))
                    ).sort((a, b) => b.event - a.event);

                    if (pastEncounters.length > 0) {
                        encountersHtml = `
                            <div class="px-3 pb-3">
                                <div class="text-[9px] text-gray-500 uppercase font-bold tracking-wider mb-1.5 text-center border-t border-gray-700/50 pt-2">Previous Encounters</div>
                                ${pastEncounters.map(m => {
                                    const t1IsTeam1 = m.league_entry_1 === t1.id;
                                    const t1Pts = t1IsTeam1 ? m.league_entry_1_points : m.league_entry_2_points;
                                    const t2Pts = t1IsTeam1 ? m.league_entry_2_points : m.league_entry_1_points;
                                    const t1Win = t1Pts > t2Pts;
                                    const t2Win = t2Pts > t1Pts;
                                    return `<div class="flex justify-between text-xs py-0.5">
                                        <span class="w-1/3 text-left ${t1Win ? 'text-emerald-400 font-bold' : 'text-gray-400'}">${t1Pts}</span>
                                        <span class="w-1/3 text-center text-[10px] text-gray-500 font-medium">GW ${m.event}</span>
                                        <span class="w-1/3 text-right ${t2Win ? 'text-emerald-400 font-bold' : 'text-gray-400'}">${t2Pts}</span>
                                    </div>`;
                                }).join('')}
                            </div>`;
                    }
                }

                detailsHtml = `
                    <div class="flex justify-between items-center p-3 text-xs text-gray-400 bg-gray-900/60">
                        <div class="text-left flex flex-col">
                            <span class="font-bold text-gray-300">Last GW: ${t1PrevScore} pts</span>
                        </div>
                        <div class="text-gray-500 uppercase text-[9px] font-bold tracking-wider">Previous GW</div>
                        <div class="text-right flex flex-col">
                            <span class="font-bold text-gray-300">Last GW: ${t2PrevScore} pts</span>
                        </div>
                    </div>
                    ${encountersHtml}`;
            } else {
                const t1Lineup = State.teamEvents[t1.entry_id];
                const t2Lineup = State.teamEvents[t2.entry_id];
                
                if (t1Lineup && t2Lineup && t1Lineup.picks && t2Lineup.picks) {
                    const t1Data = State.calculateLiveTeamData(t1Lineup.picks);
                    const t2Data = State.calculateLiveTeamData(t2Lineup.picks);

                    const c1 = Utils.getPlayableCounts(t1Data);
                    const c2 = Utils.getPlayableCounts(t2Data);

                    t1CounterHtml = `<div class="text-[9px] text-gray-400 font-mono mt-0.5 truncate">${c1.played} played · <span class="${c1.remaining > 0 ? 'text-emerald-400 font-semibold' : 'text-gray-500'}">${c1.remaining} left</span></div>`;
                    t2CounterHtml = `<div class="text-[9px] text-gray-400 font-mono mt-0.5 truncate">${c2.played} played · <span class="${c2.remaining > 0 ? 'text-emerald-400 font-semibold' : 'text-gray-500'}">${c2.remaining} left</span></div>`;

                    const buildCondensedPlayer = (pick, isBench, isAway) => {
                        if (!pick) return '';
                        const pStat = pick.static;
                        const pts = pick.stats?.total_points || 0;
                        const mins = pick.stats?.minutes || 0;
                        const fix = pick.fixture;
                        const statBadges = UI.formatStatBadges(pick.stats, pStat.element_type); 
                        
                        const isLive = fix.status === 'Live';
                        const isFT = fix.status === 'FT';
                        
                        let ptsColor = isLive ? 'text-emerald-400 font-bold' : (isFT ? 'text-gray-100 font-bold' : 'text-gray-500');
                        let nameStyle = 'text-gray-200';
                        
                        if (pick.isSubbedOut) {
                            ptsColor = 'text-gray-500';
                            nameStyle = 'text-gray-400';
                        } else if (pick.isSubbedIn) {
                            ptsColor = isLive ? 'text-emerald-300 font-extrabold' : (isFT ? 'text-white font-extrabold' : 'text-gray-400 font-bold');
                            nameStyle = 'text-emerald-200';
                        }

                        const ptsDisplay = (isLive || isFT) ? pts : '-';
                        const statusInd = (isLive || isFT)
                            ? `<span class="text-[8px] px-1 font-semibold ${isLive ? 'text-emerald-400 animate-pulse' : 'text-gray-500'}">${isLive ? mins + '\'' : 'FT'}</span>` 
                            : ``;
                            
                        let subIcon = '';
                        if (pick.isSubbedOut) subIcon = `<span class="text-red-500 text-[10px] ml-0.5">↓</span>`;
                        if (pick.isSubbedIn) subIcon = `<span class="text-emerald-500 text-[10px] ml-0.5">↑</span>`;

                        const posOpacity = pick.isSubbedOut ? 'opacity-40' : '';

                        if (isAway) {
                            return `
                            <div class="flex justify-between items-center py-1 border-b border-gray-700/40 ${(isBench && !pick.isSubbedIn) ? 'opacity-50' : ''}">
                                <div class="font-bold text-[11px] ${ptsColor} flex-shrink-0 w-4">${ptsDisplay}</div>
                                <div class="flex items-center justify-end truncate min-w-0 pl-1 w-full">
                                    ${statusInd}
                                    ${statBadges}
                                    <span class="text-[10px] font-semibold ${nameStyle} truncate ml-1 mr-1.5">${pStat.web_name || 'Unknown'}${subIcon}</span>
                                    <span class="text-[8px] font-bold ${UI.getPosClass(pStat.element_type)} ${posOpacity} px-0.5 rounded flex-shrink-0 transition-opacity">${UI.getPosName(pStat.element_type)}</span>
                                </div>
                            </div>`;
                        } else {
                            return `
                            <div class="flex justify-between items-center py-1 border-b border-gray-700/40 ${(isBench && !pick.isSubbedIn) ? 'opacity-50' : ''}">
                                <div class="flex items-center truncate min-w-0 pr-1 w-full">
                                    <span class="text-[8px] font-bold ${UI.getPosClass(pStat.element_type)} ${posOpacity} px-0.5 rounded mr-1.5 flex-shrink-0 transition-opacity">${UI.getPosName(pStat.element_type)}</span>
                                    <span class="text-[10px] font-semibold ${nameStyle} truncate mr-1">${pStat.web_name || 'Unknown'}${subIcon}</span>
                                    ${statBadges}
                                    ${statusInd}
                                </div>
                                <div class="font-bold text-[11px] ${ptsColor} flex-shrink-0 w-4 text-right">${ptsDisplay}</div>
                            </div>`;
                        }
                    };

                    detailsHtml = `
                        <div class="flex p-2">
                            <div class="w-1/2 pr-1 border-r border-gray-700/50">
                                <div class="text-[9px] text-gray-500 uppercase font-bold mb-1 tracking-wider text-left">Starters</div>
                                ${t1Data.starters.map(p => buildCondensedPlayer(p, false, false)).join('')}
                                <div class="text-[9px] text-gray-500 uppercase font-bold mt-2 mb-1 tracking-wider text-left">Bench</div>
                                ${t1Data.bench.map(p => buildCondensedPlayer(p, true, false)).join('')}
                            </div>
                            <div class="w-1/2 pl-1">
                                <div class="text-[9px] text-gray-500 uppercase font-bold mb-1 tracking-wider text-right">Starters</div>
                                ${t2Data.starters.map(p => buildCondensedPlayer(p, false, true)).join('')}
                                <div class="text-[9px] text-gray-500 uppercase font-bold mt-2 mb-1 tracking-wider text-right">Bench</div>
                                ${t2Data.bench.map(p => buildCondensedPlayer(p, true, true)).join('')}
                            </div>
                        </div>
                    `;
                }
            }

            compiledHtml += `
                <div class="bg-gray-800/90 rounded-xl shadow border border-gray-700/60 overflow-hidden cursor-pointer hover:bg-gray-750 transition-colors" onclick="document.getElementById('fixture-details-${idx}').classList.toggle('hidden'); this.querySelector('.chevron').classList.toggle('rotate-180')">
                    <div class="flex items-stretch min-h-[68px] relative py-2 pb-3.5">
                        <div class="absolute left-1/2 transform -translate-x-1/2 bottom-0.5 text-gray-600 chevron transition-transform duration-200">
                            <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7"></path></svg>
                        </div>
                        <div class="flex-1 flex flex-col justify-center px-3 min-w-0">
                            <div class="text-[10px] text-gray-400 truncate">${t1Name}</div>
                            <div class="text-xs sm:text-sm font-bold truncate ${hl1}">${t1.entry_name}</div>
                            ${t1CounterHtml}
                            ${t1FormHtml}
                        </div>
                        <div class="w-20 flex items-center justify-center bg-gray-900/40 border-x border-gray-700/50 flex-shrink-0 z-10 my-[-8px]">
                            <div class="flex items-center font-bold w-full px-1">
                                <span class="text-base flex-1 text-right ${hl1}">${pts1}</span>
                                <span class="text-gray-600 text-xs px-1.5">-</span>
                                <span class="text-base flex-1 text-left ${hl2}">${pts2}</span>
                            </div>
                        </div>
                        <div class="flex-1 flex flex-col justify-center px-3 text-right min-w-0">
                            <div class="text-[10px] text-gray-400 truncate">${t2Name}</div>
                            <div class="text-xs sm:text-sm font-bold truncate ${hl2}">${t2.entry_name}</div>
                            ${t2CounterHtml}
                            ${t2FormHtml}
                        </div>
                    </div>
                    <div id="fixture-details-${idx}" class="hidden bg-gray-900/60 border-t border-gray-700/60 shadow-inner">
                        ${detailsHtml}
                    </div>
                </div>`;
        });
        
        listEl.innerHTML = compiledHtml;
    },

    plFixtures: () => {
        const listEl = DOM.el('pl-fixtures-list');
        
        if (!State.plFixtures || State.plFixtures.length === 0) {
            listEl.innerHTML = '<div class="text-center p-4 text-xs text-gray-400 bg-gray-800 rounded-xl border border-gray-700">No Premier League fixtures found.</div>';
            return;
        }

        let compiledHtml = '';
        
        State.plFixtures.forEach((fixture, idx) => {
            const teamH = State.teamsData[fixture.team_h];
            const teamA = State.teamsData[fixture.team_a];
            
            if (!teamH || !teamA) return;
            
            const scoreH = fixture.team_h_score !== null ? fixture.team_h_score : '-';
            const scoreA = fixture.team_a_score !== null ? fixture.team_a_score : '-';
            
            let status = 'Soon', statusColor = 'text-gray-500';
            if (fixture.finished || fixture.finished_provisional) {
                status = 'FT';
                statusColor = 'text-gray-400';
            } else if (fixture.started) {
                status = fixture.minutes ? fixture.minutes + '\'' : 'Live';
                statusColor = 'text-emerald-400 animate-pulse';
            } else if (fixture.kickoff_time) {
                const kickoffDate = new Date(fixture.kickoff_time);
                status = kickoffDate.toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' });
            }
            
            const getActivePlayers = (teamId) => {
                if (!State.bootstrapStatic || !State.liveScores) return [];
                return State.bootstrapStatic.elements
                    .filter(p => p.team === teamId)
                    .map(p => ({
                        static: p,
                        stats: State.getLiveStats(p.id)
                    }))
                    .filter(p => p.stats && (p.stats.minutes > 0 || p.stats.yellow_cards > 0 || p.stats.red_cards > 0))
                    .sort((a, b) => b.stats.total_points - a.stats.total_points);
            };
            
            const homePlayers = getActivePlayers(fixture.team_h);
            const awayPlayers = getActivePlayers(fixture.team_a);
            
            const buildCondensedPlayer = (p, isAway) => {
                const pStat = p.static;
                const pts = p.stats?.total_points || 0;
                const fix = Render.getFixtureStatus(pStat.team);
                const statBadges = UI.formatStatBadges(p.stats, pStat.element_type); 
                
                const isLive = fix.status === 'Live';
                const isFT = fix.status === 'FT';
                
                let ptsColor = isLive ? 'text-emerald-400 font-bold' : (isFT ? 'text-gray-100 font-bold' : 'text-gray-500');
                
                if (isAway) {
                    return `
                    <div class="flex justify-between items-center py-1 border-b border-gray-700/40">
                        <div class="font-bold text-[11px] ${ptsColor} flex-shrink-0 w-4">${pts}</div>
                        <div class="flex items-center justify-end truncate min-w-0 pl-1 w-full">
                            ${statBadges}
                            <span class="text-[10px] font-semibold text-gray-200 truncate ml-1 mr-1.5">${pStat.web_name || 'Unknown'}</span>
                            <span class="text-[8px] font-bold ${UI.getPosClass(pStat.element_type)} px-0.5 rounded flex-shrink-0">${UI.getPosName(pStat.element_type)}</span>
                        </div>
                    </div>`;
                } else {
                    return `
                    <div class="flex justify-between items-center py-1 border-b border-gray-700/40">
                        <div class="flex items-center truncate min-w-0 pr-1 w-full">
                            <span class="text-[8px] font-bold ${UI.getPosClass(pStat.element_type)} px-0.5 rounded mr-1.5 flex-shrink-0">${UI.getPosName(pStat.element_type)}</span>
                            <span class="text-[10px] font-semibold text-gray-200 truncate mr-1">${pStat.web_name || 'Unknown'}</span>
                            ${statBadges}
                        </div>
                        <div class="font-bold text-[11px] ${ptsColor} flex-shrink-0 w-4 text-right">${pts}</div>
                    </div>`;
                }
            };

            let detailsHtml = '';
            if (homePlayers.length === 0 && awayPlayers.length === 0) {
                detailsHtml = '<div class="p-3 text-center text-xs text-gray-500">No active player data yet.</div>';
            } else {
                detailsHtml = `
                    <div class="flex p-2">
                        <div class="w-1/2 pr-1 border-r border-gray-700/50">
                            ${homePlayers.map(p => buildCondensedPlayer(p, false)).join('')}
                        </div>
                        <div class="w-1/2 pl-1">
                            ${awayPlayers.map(p => buildCondensedPlayer(p, true)).join('')}
                        </div>
                    </div>
                `;
            }

            compiledHtml += `
                <div class="bg-gray-800/90 rounded-xl shadow border border-gray-700/60 overflow-hidden cursor-pointer hover:bg-gray-750 transition-colors" onclick="document.getElementById('pl-fixture-details-${idx}').classList.toggle('hidden'); this.querySelector('.chevron').classList.toggle('rotate-180')">
                    <div class="flex items-stretch min-h-[64px] relative py-2 pb-3.5">
                        <div class="absolute left-1/2 transform -translate-x-1/2 bottom-0.5 text-gray-600 chevron transition-transform duration-200">
                            <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7"></path></svg>
                        </div>
                        <div class="flex-1 flex flex-col justify-center px-3 min-w-0">
                            <div class="text-xs sm:text-sm font-bold truncate text-gray-200">${teamH.name || teamH.short_name}</div>
                        </div>
                        <div class="w-24 flex flex-col items-center justify-center bg-gray-900/40 border-x border-gray-700/50 flex-shrink-0 z-10 py-1">
                            <div class="flex items-center font-bold w-full px-1">
                                <span class="text-base flex-1 text-right text-gray-200">${scoreH}</span>
                                <span class="text-gray-600 text-xs px-1.5">-</span>
                                <span class="text-base flex-1 text-left text-gray-200">${scoreA}</span>
                            </div>
                            <div class="text-[9px] font-semibold ${statusColor} mt-0.5">${status}</div>
                        </div>
                        <div class="flex-1 flex flex-col justify-center px-3 text-right min-w-0">
                            <div class="text-xs sm:text-sm font-bold truncate text-gray-200">${teamA.name || teamA.short_name}</div>
                        </div>
                    </div>
                    <div id="pl-fixture-details-${idx}" class="hidden bg-gray-900/60 border-t border-gray-700/60 shadow-inner">
                        ${detailsHtml}
                    </div>
                </div>`;
        });
        
        listEl.innerHTML = compiledHtml;
    },

    table: () => {
        const tbody = DOM.el('table-body');
        const thead = DOM.el('table-head');
        let tbodyHtml = ''; 

        const matches = State.leagueDetails.matches ? State.leagueDetails.matches.filter(m => m.event == State.currentGW) : [];
        const isH2H = matches.length > 0;
        const isInactive = State.appPhase === 'INACTIVE';
        
        DOM.el('table-title').innerText = isInactive ? "Overall Standings" : "Live Standings";

        const rankTh = isInactive ? '' : '<th class="px-1.5 py-2 text-center w-5"></th>';
        if (isH2H) {
            thead.innerHTML = `<tr><th class="px-3 py-2 text-center w-6">#</th>${rankTh}<th class="px-3 py-2">Team</th><th class="px-2.5 py-2 text-center">${isInactive ? 'W-D-L' : 'Res'}</th><th class="px-2.5 py-2 text-center">Pts</th><th class="px-2.5 py-2 text-center bg-emerald-950/40 text-emerald-400 font-bold">H2H</th></tr>`;
        } else {
            thead.innerHTML = `<tr><th class="px-3 py-2 text-center w-6">#</th>${rankTh}<th class="px-3 py-2">Team</th><th class="px-2.5 py-2 text-center">Total</th><th class="px-2.5 py-2 text-center bg-emerald-950/40 text-emerald-400 font-bold">Live</th></tr>`;
        }

        let liveH2H = {};
        if (!isInactive) {
            matches.forEach(m => {
                const entry1 = m.league_entry_1 || m.entry_1_entry;
                const entry2 = m.league_entry_2 || m.entry_2_entry;
                const p1 = State.entries[entry1]?.livePoints || 0;
                const p2 = State.entries[entry2]?.livePoints || 0;
                
                liveH2H[entry1] = { pts: p1>p2 ? 3 : p1===p2 ? 1 : 0, w: p1>p2?1:0, d: p1===p2?1:0, l: p1<p2?1:0, res: p1>p2?'W':p1===p2?'D':'L' };
                liveH2H[entry2] = { pts: p2>p1 ? 3 : p1===p2 ? 1 : 0, w: p2>p1?1:0, d: p1===p2?1:0, l: p2<p1?1:0, res: p2>p1?'W':p2===p1?'D':'L' };
            });
        }

        let tableData = (State.leagueDetails.standings || []).map(s => {
            const h2hUpdate = liveH2H[s.league_entry] || { pts: 0, w: 0, d: 0, l: 0, res: '-' };
            const livePts = isInactive ? 0 : (State.entries[s.league_entry]?.livePoints || 0);
            return {
                ...s,
                entryDetails: State.entries[s.league_entry],
                liveFPLPts: livePts,
                projectedH2HPts: (s.total || 0) + h2hUpdate.pts,
                projectedTotalFPL: (s.points_for || s.total || 0) + livePts,
                projectedW: (s.matches_won || 0) + h2hUpdate.w,
                projectedD: (s.matches_drawn || 0) + h2hUpdate.d,
                projectedL: (s.matches_lost || 0) + h2hUpdate.l,
                gwResult: h2hUpdate.res
            };
        });

        tableData.sort((a, b) => isH2H ? (b.projectedH2HPts - a.projectedH2HPts || b.projectedTotalFPL - a.projectedTotalFPL) : (b.projectedTotalFPL - a.projectedTotalFPL));

        tableData.forEach((team, idx) => {
            const currentRank = idx + 1;
            const prevRank = team.rank || currentRank; 
            let rankIcon = '<svg class="w-3.5 h-3.5 mx-auto text-gray-600" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M20 12H4"></path></svg>';
            
            if (!isInactive) {
                if (currentRank < prevRank) rankIcon = '<svg class="w-3.5 h-3.5 mx-auto arrow-up" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 10l7-7m0 0l7 7m-7-7v18"></path></svg>';
                else if (currentRank > prevRank) rankIcon = '<svg class="w-3.5 h-3.5 mx-auto arrow-down" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 14l-7 7m0 0l-7-7m7 7V3"></path></svg>';
            }

            const rowClass = 'bg-gray-800/40';
            const fName = Utils.getManagerName(team.entryDetails);
            const rankTd = isInactive ? '' : `<td class="px-1.5 py-2.5 text-center">${rankIcon}</td>`;
            const teamFormHtml = UI.renderFormSquares(State.getTeamForm(team.league_entry));

            if(isH2H) {
                let resColor = 'text-gray-500';
                if (team.gwResult === 'W') resColor = 'text-emerald-400';
                else if (team.gwResult === 'L') resColor = 'text-rose-400';

                tbodyHtml += `
                    <tr class="hover:bg-gray-700/30 transition-colors ${rowClass}">
                        <td class="px-3 py-2.5 text-center font-medium text-gray-400 text-xs">${currentRank}</td>
                        ${rankTd}
                        <td class="px-3 py-2.5">
                            <div class="text-xs font-bold text-gray-100 truncate max-w-[120px]">${team.entryDetails?.entry_name || 'Unknown'}</div>
                            <div class="flex items-center space-x-2">
                                <div class="text-[10px] text-gray-400">${fName}</div>
                                ${teamFormHtml}
                            </div>
                        </td>
                        ${isInactive 
                            ? `<td class="px-2.5 py-2.5 text-center text-xs text-gray-300 font-mono">${team.projectedW}-${team.projectedD}-${team.projectedL}</td>` 
                            : `<td class="px-2.5 py-2.5 text-center text-xs font-bold ${resColor}">${team.gwResult}</td>`
                        }
                        <td class="px-2.5 py-2.5 text-center text-xs font-semibold text-gray-300">${team.projectedTotalFPL}</td>
                        <td class="px-2.5 py-2.5 text-center text-xs font-bold text-emerald-400 bg-emerald-950/30">${team.projectedH2HPts}</td>
                    </tr>`;
            } else {
                tbodyHtml += `
                    <tr class="hover:bg-gray-700/30 transition-colors ${rowClass}">
                        <td class="px-3 py-2.5 text-center font-medium text-gray-400 text-xs">${currentRank}</td>
                        ${rankTd}
                        <td class="px-3 py-2.5">
                            <div class="text-xs font-bold text-gray-100 truncate max-w-[120px]">${team.entryDetails?.entry_name || 'Unknown'}</div>
                            <div class="flex items-center space-x-2">
                                <div class="text-[10px] text-gray-400">${fName}</div>
                                ${teamFormHtml}
                            </div>
                        </td>
                        <td class="px-2.5 py-2.5 text-center text-xs text-gray-300">${team.projectedTotalFPL}</td>
                        <td class="px-2.5 py-2.5 text-center text-xs font-bold text-emerald-400 bg-emerald-950/30">${isInactive ? team.projectedTotalFPL : team.liveFPLPts}</td>
                    </tr>`;
            }
        });
        
        tbody.innerHTML = tbodyHtml;
    }
};

let touchstartY = 0;
let touchendY = 0;
const mainContainer = document.getElementById('main-scroll-container');
const ptrEl = document.getElementById('ptr-element');

mainContainer.addEventListener('touchstart', e => {
    touchstartY = e.changedTouches[0].screenY;
}, {passive: true});

mainContainer.addEventListener('touchmove', e => {
    touchendY = e.changedTouches[0].screenY;
    if (mainContainer.scrollTop === 0 && touchendY > touchstartY) {
        const pullDist = Math.min(touchendY - touchstartY, 120);
        ptrEl.style.transform = `translateY(${pullDist}px)`;
        ptrEl.style.opacity = `${pullDist / 80}`;
        if (pullDist > 70) {
            document.getElementById('ptr-text').innerText = 'Release to refresh';
        }
    }
}, {passive: true});

mainContainer.addEventListener('touchend', e => {
    touchendY = e.changedTouches[0].screenY;
    if (mainContainer.scrollTop === 0 && (touchendY - touchstartY) > 70) {
        ptrEl.style.transform = `translateY(56px)`;
        document.getElementById('ptr-text').innerText = 'Refreshing...';
        API.refreshData(true).then(() => {
            ptrEl.style.transform = `translateY(0px)`;
            ptrEl.style.opacity = '0';
            document.getElementById('ptr-text').innerText = 'Pull down to refresh...';
        });
    } else {
        ptrEl.style.transform = `translateY(0px)`;
        ptrEl.style.opacity = '0';
    }
}, {passive: true});

window.onload = API.init;