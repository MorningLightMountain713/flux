const shared = require('../shared.js');

module.exports = {
  ...shared,
  database: {
    "url": "25.192.0.2",
    "port": 27017,
    "local": {
        "database": "node03_zelfluxlocal",
        "collections": {
            "loggedUsers": "loggedusers",
            "activeLoginPhrases": "activeloginphrases",
            "activeSignatures": "activesignatures",
            "loginSignatures": "loginsignatures",
            "geolocation": "geolocation",
            "benchmark": "benchmark",
            "appTamperingEvents": "apptamperingevents",
            "nodeStartupTracker": "nodestartuptracker",
            "nodeIdentity": "nodeidentity",
            "policyDocuments": "policydocuments",
            "ipRanges": "ipranges",
            "nodeLocations": "nodelocations",
            "ownAddress": "ownaddress",
            "dosRecurrence": "dosrecurrence",
            "upnpMappings": "upnpmappings",
            "syncthingDroppedDevices": "syncthingdroppeddevices",
            "unannouncedRemovals": "unannouncedremovals",
            "quorumGrants": "quorumgrants",
            "fileOperations": "fileoperations",
            "foundingCommittees": "foundingcommittees",
            "capabilityTransitions": "capabilitytransitions"
        }
    },
    "daemon": {
        "database": "node03_zelcashdata",
        "collections": {
            "scannedHeight": "scannedheight",
            "fluxnodeAddresses": "fluxnodeaddresses",
            "appsHashes": "zelappshashes"
        }
    },
    "appslocal": {
        "database": "node03_localzelapps",
        "collections": {
            "appsInformation": "zelappsinformation",
            "appsRuntimeState": "zelappsruntimestate",
            "appsPlacements": "zelappsplacements",
            "pendingAppTeardowns": "zelappspendingteardowns",
            "appIdentityMoves": "zelappsidentitymoves",
            "instanceResources": "zelappsinstanceresources",
            "cachedImages": "cachedimages",
            "playgroundSessions": "playgroundsessions"
        }
    },
    "appsglobal": {
        "database": "node03_globalzelapps",
        "collections": {
            "appMessages": "appmessages",
            "appsMessages": "zelappsmessages",
            "appDecisions": "appdecisions",
            "appsInformation": "zelappsinformation",
            "appsTemporaryMessages": "zelappstemporarymessages",
            "appsHeldMessages": "zelappsheldmessages",
            "appsUnpayableMessages": "appsunpayablemessages",
            "appsInstallingLocations": "appsinstallinglocations",
            "limitCounterRecords": "limitcounterrecords",
            "appsInstallingErrorsLocations": "appsInstallingErrorsLocations",
            "appStateEvents": "appstateevents",
            "appsInstallingBroadcasts": "fluxappinstallingbroadcasts",
            "appsInstallingErrorsBroadcasts": "fluxappinstallingerrorsbroadcasts",
            "appContentManifests": "appcontentmanifests",
            "appsIngressAttestations": "appingressattestations",
            "appsIngressAttestationDigests": "appingressattestationdigests"
        }
    },
    "marketplace": {
        "database": "node03_marketplace",
        "collections": {
            "templates": "marketplacetemplates"
        }
    },
    "chainparams": {
        "database": "node03_chainparams",
        "collections": {
            "chainMessages": "chainmessages",
            "priceMessages": "pricemessages",
            "rateMessages": "ratemessages",
            "priceModifierMessages": "pricemodifiermessages",
            "oracleKeyMessages": "oraclekeymessages",
            "unclaimedPaymentMessages": "unclaimedpaymentmessages",
            "policyGroupMessages": "policygroupmessages"
        }
    }
},
};
