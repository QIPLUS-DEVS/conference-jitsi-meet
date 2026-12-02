local async = require 'util.async';
local http = require 'net.http';
local jid = require 'util.jid';
local json = require 'cjson.safe';
local st = require 'util.stanza';

local endpoint = 'http://conference-media-worker:8080/claim';
local token = os.getenv('CONFERENCE_MEDIA_SERVICE_TOKEN');
local muc_domain = os.getenv('XMPP_MUC_DOMAIN') or 'conference.meet.jitsi';
local transcription_tag = 'jitsi_participant_requestingTranscription';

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
    http.request(endpoint, {
        method = 'POST';
        headers = { ['Authorization'] = 'Bearer ' .. token; ['Content-Type'] = 'application/json' };
        body = json.encode({ roomName = room; actorUid = uid; kind = kind });
    }, function(body, code)
        if code == 200 then result = json.decode(body); end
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
        file_recording_metadata = { qiplus_capture_id = capture.id };
    });
end, 50);

local function gate_transcription(event)
    local stanza = event.stanza;
    local request = stanza:get_child(transcription_tag);
    if not request then return; end

    local session = event.origin;
    if request:get_text() ~= 'true' then
        session.qiplus_transcription = nil;
        return;
    end

    local room, uid = identity(event);
    local current = session.qiplus_transcription;
    if room and current and current.room == room and current.expires > os.time() then
        current.presence = st.clone(stanza);
        return;
    end

    local capture = room and claim(room, uid, 'transcription');
    if capture then
        local request_state = { room = room; expires = os.time() + capture.maxMinutes * 60; presence = st.clone(stanza) };
        session.qiplus_transcription = request_state;
        module:add_timer(capture.maxMinutes * 60, function()
            if session.qiplus_transcription == request_state then
                session.qiplus_transcription = nil;
                request_state.presence:remove_children(transcription_tag);
                if not session.destroyed then prosody.core_post_stanza(session, request_state.presence); end
            end
        end);
    else
        stanza:remove_children(transcription_tag);
    end
end

module:hook('pre-presence/full', gate_transcription, 50);
module:hook('pre-presence/bare', gate_transcription, 50);
