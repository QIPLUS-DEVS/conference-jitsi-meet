-- Run in the same Prosody image as Conference with a dummy CONFERENCE_MEDIA_SERVICE_TOKEN.
local st = require 'prosody.util.stanza';
package.loaded['util.stanza'] = st;
package.loaded['util.jid'] = require 'prosody.util.jid';
local json = require 'cjson.safe';
local domain = 'conference.meet.jitsi';
local room = 'test@' .. domain;
local sender = 'user@meet.jitsi/device';
local shared, hooks, timers, calls = {}, {}, {}, {};
local allow, member = true, true;
local meeting = { get_occupant_jid = function(_, from) return member and from == sender and room .. '/user'; end };
prosody = { hosts = { [domain] = { modules = { muc = {
    get_room_from_jid = function(id) if id == room then return meeting; end end
} } } }, core_post_stanza = function() end };
package.loaded['util.async'] = { waiter = function() return function() end, function() end; end };
package.loaded['net.http'] = { request = function(url, options, callback)
    local payload = json.decode(options.body);
    calls[#calls + 1] = payload;
    if url:match('/claim$') then
        callback(json.encode({ id = 'capture-' .. #calls, maxMinutes = 60 }), allow and 200 or 403);
    else
        callback('{}', 200);
    end
end };
local function load_host(host)
    module = { host = host, shared = function() return shared; end,
        hook = function(_, name, fn)
            hooks[name] = hooks[name] or {};
            table.insert(hooks[name], fn);
        end,
        add_timer = function(_, delay, fn) timers[delay] = fn; end };
    assert(loadfile('mod_qiplus_conference_media.lua', 't', setmetatable({ module = module }, { __index = _G })))();
end
load_host('meet.jitsi');
load_host(domain);
local user = { moderator = true, qiplus_uid = 'webmaster' };
local session = { auth_token = 'test', jitsi_meet_context_user = user, jitsi_meet_room = 'test',
    send = function(reply) assert(reply.attr.type == 'error'); end };
local function send(name, stanza)
    for _, hook in ipairs(hooks[name]) do
        if hook({ origin = session, stanza = stanza, room = { jid = room } }) then return false; end
    end
    return true;
end
local function dial(target)
    local iq = st.iq({ type = 'set', from = sender, to = room .. '/focus', id = 'test' });
    iq:tag('dial', { xmlns = 'urn:xmpp:rayo:1', to = 'jitsi_meet_transcribe' })
        :tag('header', { xmlns = 'urn:xmpp:rayo:1', name = 'JvbRoomName', value = target or room });
    return send('pre-iq/full', iq);
end
local function presence()
    local pr = st.presence({ from = sender, to = room .. '/user' });
    pr:tag('jitsi_participant_requestingTranscription'):text('true'):up();
    send('pre-presence/full', pr);
end
local function status(value)
    local pr = st.presence({ from = 'transcriber@hidden.meet.jitsi/service' });
    pr:tag('transcription-status', { status = value }):up();
    send('muc-occupant-pre-change', pr);
end
presence();
assert(dial() and #calls == 1 and calls[1].actorUid == 'webmaster');
status('ON');
timers[0]();
assert(calls[2].signal == 'started');
status('OFF');
timers[3]();
assert(calls[3].signal == 'finished' and not shared[room]);
-- A second dial may arrive without a presence change.
assert(dial() and #calls == 4 and shared[room].id == 'capture-4');
presence();
assert(#calls == 4);
status('ON');
timers[0]();
assert(calls[5].signal == 'started' and calls[5].id == 'capture-4');
status('OFF');
timers[3]();
assert(not shared[room]);
user.moderator = false;
assert(not dial());
user.moderator = true;
member = false;
assert(not dial());
member = true;
session.jitsi_meet_room = 'other';
assert(not dial());
session.jitsi_meet_room = 'test';
assert(not dial('other@' .. domain) and #calls == 6);
allow = false;
assert(not dial() and #calls == 7 and not shared[room]);
print('OK: presence + dial, restart, immediate status, access checks');
