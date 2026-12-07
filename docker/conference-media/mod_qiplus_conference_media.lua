local async = require 'util.async';
local http = require 'net.http';
local jid = require 'util.jid';
local json = require 'cjson.safe';
local st = require 'util.stanza';

local endpoint = 'http://conference-media-worker:8080/';
local token = os.getenv('CONFERENCE_MEDIA_SERVICE_TOKEN');
local muc_domain = os.getenv('XMPP_MUC_DOMAIN') or 'conference.meet.jitsi';
local transcription_tag = 'jitsi_participant_requestingTranscription';
local transcriptions = module:shared('/qiplus/conference-media/transcriptions');
local transcriber = (os.getenv('JIGASI_TRANSCRIBER_USER') or 'transcriber') .. '@'
    .. (os.getenv('XMPP_HIDDEN_DOMAIN') or 'hidden.meet.jitsi');

if module.host == muc_domain then
    local function observe_transcriber(event)
        local active = transcriptions[event.room.jid];
        if not active or jid.bare(event.stanza.attr.from) ~= transcriber then return; end
        local extension = event.stanza:get_child('transcription-status', 'jabber:client')
            or event.stanza:get_child('transcription-status');
        local status = extension and extension.attr.status and extension.attr.status:lower();
        if status == 'on' then
            if not active.started then
                active.started = true;
                -- Report immediately without creating another polling timer.
                module:add_timer(0, function() active.check(); end);
            end
        elseif status == 'off' then
            active.ended = true;
        end
    end

    module:hook('muc-occupant-pre-join', observe_transcriber, -50);
    module:hook('muc-occupant-pre-change', observe_transcriber, -50);
    module:hook('muc-occupant-left', function(event)
        local active = transcriptions[event.room.jid];
        if active and event.occupant.bare_jid == transcriber then active.ended = true; end
    end);
    return;
end

local function worker(path, body, callback)
    http.request(endpoint .. path, {
        method = 'POST';
        headers = { ['Authorization'] = 'Bearer ' .. token; ['Content-Type'] = 'application/json' };
        body = json.encode(body);
    }, function(response, code)
        callback(code == 200 and json.decode(response) or nil);
    end);
end

local function identity(event)
    local session = event.origin;
    local user = session.jitsi_meet_context_user;
    local room = session.jitsi_meet_room;
    local target = event.stanza.attr.to;
    if token and #token > 0 and session.auth_token and user and user.moderator == true
        and user.qiplus_uid and room and target
        and jid.host(target) == muc_domain and jid.node(target) == room:lower() then
        return room, user.qiplus_uid;
    end
end

local function claim(room, uid, kind)
    local wait, done = async.waiter();
    local result;
    worker('claim', { roomName = room; actorUid = uid; kind = kind }, function(response)
        result = response;
        done();
    end);
    wait();
    return result and result.id and result or nil;
end

module:hook('pre-iq/full', function(event)
    local stanza = event.stanza;
    local jibri = stanza:get_child('jibri', 'http://jitsi.org/protocol/jibri');
    if not jibri or stanza.attr.type ~= 'set' or (jibri.attr.action or ''):lower() ~= 'start' then
        return;
    end
    local room, uid = identity(event);
    local capture = room and (jibri.attr.recording_mode or ''):lower() == 'file'
        and claim(room, uid, 'recording');
    if not capture then
        event.origin.send(st.error_reply(stanza, 'auth', 'forbidden'));
        return true;
    end
    jibri.attr.app_data = json.encode({
        file_recording_metadata = {
            qiplus_capture_id = capture.id;
            qiplus_room = room;
            qiplus_proof = capture.recordingProof;
        };
    });
end, 50);

local function clear_transcription(active)
    active.stopping = true;
    local presence = active.presence;
    active.presence = nil;
    if presence and not active.origin.destroyed then
        presence:remove_children(transcription_tag);
        presence:remove_children('x', 'http://jabber.org/protocol/muc');
        presence:tag(transcription_tag):text('false'):up();
        prosody.core_post_stanza(active.origin, presence);
    end

    -- Jigasi can keep running from room metadata even after the participant flag is cleared.
    local muc_host = prosody.hosts[muc_domain];
    local muc = muc_host and muc_host.modules.muc;
    local room = muc and muc.get_room_from_jid(active.room_jid);
    local recording = room and room.jitsiMetadata and room.jitsiMetadata.recording;
    if type(recording) == 'table' and recording.isTranscribingEnabled == true then
        recording.isTranscribingEnabled = false;
        module:context(muc_domain):fire_event('room-metadata-changed', { room = room });
    end
end

local function check_transcription(active)
    if transcriptions[active.room_jid] ~= active then return; end

    local now = os.time();
    if not active.started and now >= active.start_deadline then active.ended = true; end
    if active.ended or active.stopping or now >= active.expires then clear_transcription(active); end
    if now >= active.expires + 120 then
        transcriptions[active.room_jid] = nil;
        return;
    end
    if active.pending then return 3; end

    local signal;
    if active.ended then
        signal = active.started and 'finished' or 'failed';
    elseif active.started and not active.reported_started then
        signal = 'started';
    end
    if active.stopping and not signal then return 3; end

    active.pending = true;
    worker('transcription-state', { id = active.id; roomName = active.room; signal = signal }, function(result)
        active.pending = false;
        if not result or transcriptions[active.room_jid] ~= active then return; end
        if signal == 'started' then active.reported_started = true; end
        if result.stop then clear_transcription(active); end
        if signal == 'finished' or signal == 'failed' then transcriptions[active.room_jid] = nil; end
    end);
    return 3;
end

local function begin_transcription(room, uid, room_jid, session, presence)
    local capture = room and claim(room, uid, 'transcription');
    if capture then
        local now = os.time();
        local active = {
            id = capture.id; room = room; room_jid = room_jid; origin = session; presence = presence;
            start_deadline = now + 120; expires = now + capture.maxMinutes * 60;
        };
        active.check = function() check_transcription(active); end;
        transcriptions[room_jid] = active;
        module:add_timer(3, function()
            return check_transcription(active);
        end);
        module:add_timer(capture.maxMinutes * 60, function()
            if transcriptions[room_jid] == active then clear_transcription(active); end
        end);
        return true;
    end
    return false;
end

-- Jitsi can dial again without sending a changed presence after a server-side stop.
-- Authorize the new capture before the focus invites Jigasi, even on this path.
module:hook('pre-iq/full', function(event)
    local stanza = event.stanza;
    local dial = stanza:get_child('dial', 'urn:xmpp:rayo:1');
    if stanza.attr.type ~= 'set' or not dial or (dial.attr.to or ''):lower() ~= 'jitsi_meet_transcribe' then
        return;
    end
    local room, uid = identity(event);
    local room_jid = room and jid.bare(stanza.attr.to);
    local muc_host = prosody.hosts[muc_domain];
    local muc = muc_host and muc_host.modules.muc;
    local meeting = room_jid and muc and muc.get_room_from_jid(room_jid);
    local header = dial:get_child('header', 'urn:xmpp:rayo:1');
    if meeting and meeting:get_occupant_jid(stanza.attr.from) and jid.resource(stanza.attr.to) == 'focus'
        and header and header.attr.name == 'JvbRoomName' and header.attr.value == room_jid then
        local current = transcriptions[room_jid];
        if current then
            if current.origin == event.origin and not current.stopping and not current.ended
                and current.expires > os.time() then return; end
        elseif begin_transcription(room, uid, room_jid, event.origin, nil) then
            return;
        end
    end
    event.origin.send(st.error_reply(stanza, 'auth', 'forbidden'));
    return true;
end, 50);

local function gate_transcription(event)
    local stanza = event.stanza;
    local request = stanza:get_child(transcription_tag);
    if not request then return; end

    local session = event.origin;
    local room_jid = stanza.attr.to and jid.bare(stanza.attr.to);
    local current = room_jid and transcriptions[room_jid];
    if request:get_text() ~= 'true' then
        if current and current.origin == session then current.presence = nil; end
        return;
    end

    local room, uid = identity(event);
    if room and current and current.origin == session then
        if current.stopping or current.ended or current.expires <= os.time() then
            stanza:remove_children(transcription_tag);
        else
            current.presence = st.clone(stanza);
        end
        return;
    end

    if current or not room or not begin_transcription(room, uid, room_jid, session, st.clone(stanza)) then
        stanza:remove_children(transcription_tag);
    end
end

module:hook('pre-presence/full', gate_transcription, 50);
module:hook('pre-presence/bare', gate_transcription, 50);
