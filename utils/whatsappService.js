
const axios = require("axios");

const sendWhatsApp = async (
    mobile,
    templateName,
    link,
    orderId = null
) => {
    try {
        let formatted = mobile.toString().startsWith("+91")
            ? mobile.toString()
            : "+91" + mobile.toString();

        let placeholders = [];

        if (templateName === "photos_selection_message__v3") {
            placeholders = [];

            if (!orderId) {
                throw new Error(
                    "Order ID required for photos selection template"
                );
            }
        }
        else if (
            [
                "weblink_v4",
                "edited_photos_v5",
                "reel_v5",
                "album_v5",
                "editedvideo__photos_v6",
                "editedvideo__photos_v7",
                "cinematic_video__photos_v8",
            ].includes(templateName)
        ) {
            placeholders = [String(orderId), String(link)];
        }
        else if (templateName === "testing_capsule_3") {
            placeholders = orderId ? [String(orderId)] : [""];
        }
        else {
            placeholders = orderId
                ? [String(orderId), link]
                : [link];
        }

        const templateData = {
            body: {
                placeholders
            }
        };

        // Only photos selection template needs this header
        if (templateName === "photos_selection_message__v3") {
            templateData.header = {
                type: "TEXT",
                placeholder: String(orderId)
            };
        }

        const payload = {
            messages: [
                {
                    from: "+917338584828",
                    to: formatted,
                    content: {
                        templateName,
                        language: "en",
                        templateData
                    }
                }
            ]
        };

        const res = await axios.post(
            "https://public.doubletick.io/whatsapp/message/template",
            payload,
            {
                headers: {
                    accept: "application/json",
                    "content-type": "application/json",
                    Authorization: "key_fHOm5tEzbfSWRbC29LoZkYd0vpqaU7B22Q2iSL2vgawcN3k0D75iXNSPRen3ie7Qj3L7C6r5EhH4lLYeL1dCtPj9WyQ9wPm2abK1wltW8bYXVR5xvjLfPeQgfRld3ws1lkkRduX6tfrHbmYnbhbYnau3HSfJAylSmBso4m5qjO7vm4YjbhtqMbdkNK2EoNPXqM5SdxThyeGvSlvoA8JCVhGvL98yrocJJ7JfhBasgsEnN7qArGvPdsswdhys"
                },
                timeout: 15000
            }
        );

        console.log("DOUBLE TICK FULL RESPONSE:", {
            templateName,
            status: res.status,
            response: JSON.stringify(res.data, null, 2)
        });

        return true;

    } catch (err) {
        console.error("DOUBLE TICK FAILED:", {
            templateName,
            status: err.response?.status,
            response: err.response?.data,
            message: err.message
        });

        return false;
    }
};

module.exports = { sendWhatsApp };
