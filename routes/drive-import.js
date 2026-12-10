const express = require("express");
const router = express.Router();
const axios = require("axios");
const fs = require("fs");
const path = require("path");
const OrderModel = require("../models/order");
const FolderModel = require("../models/folder");
const userModel = require("../models/user")
const {
  generateThumbnail,
  uploadFileToS3,
} = require("../store/multerS3Config");
const fsp = require("fs").promises;
const EventinvitesModel = require("../models/event-invite")
const capsuleGenerateShortCode = require("../utils/capsuleGenerateShortCode");
const { sendWhatsApp } = require('../utils/whatsappService');


const apiKey = process.env.GOOGLE_DRIVE_API_KEY;
const deploymentId = process.env.GOOGLE_SCRIPT_DEPLOYMENT_ID;

// =================== Helpers ===================

// Extract folder ID from Google Drive URL
function getFolderIdFromUrl(url) {
  const regex = /\/folders\/([a-zA-Z0-9_-]+)(\?.*)?$/;
  const match = url.match(regex);
  return match ? match[1] : null;
}

// Download file from Google Drive
async function downloadFile(url, dest) {
  const writer = fs.createWriteStream(dest);
  const response = await axios({
    url,
    method: "GET",
    responseType: "stream",
  });
  response.data.pipe(writer);
  return new Promise((resolve, reject) => {
    writer.on("finish", resolve);
    writer.on("error", reject);
  });
}

// Check if Google Drive folder is public
async function isFolderPubliclyAccessible(folderId, apiKey) {
  try {
    const metadataUrl = `https://www.googleapis.com/drive/v3/files/${folderId}?fields=permissions&key=${apiKey}`;
    const response = await axios.get(metadataUrl);
    const permissions = response.data.permissions || [];

    if (
      permissions.some(
        (perm) =>
          perm.type === "anyone" &&
          (perm.role === "viewer" ||
            perm.role === "reader" ||
            perm.role === "writer")
      )
    ) {
      return true;
    }

    // Fallback test
    const testUrl = `https://www.googleapis.com/drive/v3/files?q='${folderId}' in parents and trashed=false&key=${apiKey}&fields=files(id)`;
    await axios.get(testUrl);
    return true;
  } catch (error) {
    return false;
  }
}

// =================== Main Upload Logic ===================
async function handleDriveFolderUpload(folderUrl, vendorId) {
  const folderId = getFolderIdFromUrl(folderUrl);
  if (!folderId) throw new Error("Invalid Google Drive folder URL");
  if (!apiKey) throw new Error("Google Drive API key not configured");

  // check access
  const isPublic = await isFolderPubliclyAccessible(folderId, apiKey);
  if (!isPublic)
    throw new Error("Google Drive folder link is not publicly accessible");

  const order = await OrderModel.findOne({ order_id: vendorId - 10800 });
  if (!order) throw new Error("Order not found");

  const customerId = order.fromId;
  const phoneNo = order.phone_no;
  const folderName = `${vendorId}`;

  let existingFolder = await FolderModel.findOne({ folderName, customerId });
  if (!existingFolder) {
    const folder = new FolderModel({ folderName, customerId, vendorId });
    await folder.save();
    existingFolder = folder;
  }

  // temp dir
  const tempDir = path.join(__dirname, "uploads");
  if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });

  // list files
  let files = [];
  let pageToken = null;
  do {
    let listUrl = `https://www.googleapis.com/drive/v3/files?q='${folderId}' in parents and trashed=false and mimeType contains 'image/'&key=${apiKey}&fields=nextPageToken,files(id,name,mimeType)`;
    if (pageToken) listUrl += `&pageToken=${pageToken}`;
    const listRes = await axios.get(listUrl);
    files = files.concat(listRes.data.files);
    pageToken = listRes.data.nextPageToken;
  } while (pageToken);

  if (files.length === 0) throw new Error("No images found in the folder");

  const folderPath = `${folderName}_${customerId}`;

  // process files
  const uploadPromises = files.map(async (file) => {
  let filePath;
  let thumbnailPath;

  try {
    const originalName = file.name;
    const fileName = `${Date.now()}_${originalName}`;

    filePath = path.join(tempDir, fileName);
    thumbnailPath = path.join(
      tempDir,
      `thumb_${fileName.replace(/\.(png|jpeg|jpg)$/i, "")}.webp`
    );

    const downloadUrl = `https://drive.google.com/uc?export=download&id=${file.id}`;

    // DOWNLOAD
    await downloadFile(downloadUrl, filePath);

    console.log(`Processing file: ${fileName}`);

    // UPLOAD ORIGINAL
    const s3UploadPromise = uploadFileToS3(
      filePath,
      fileName,
      folderPath,
      phoneNo
    );

    // THUMBNAIL
    await generateThumbnail(filePath, thumbnailPath);

    const thumbFileName = `thumb_${fileName.replace(
      /\.(png|jpeg|jpg)$/i,
      ""
    )}.webp`;

    const s3ThumbPromise = uploadFileToS3(
      thumbnailPath,
      thumbFileName,
      folderPath,
      phoneNo
    );

    const [s3Response, s3ThumbResponse] = await Promise.all([
      s3UploadPromise,
      s3ThumbPromise,
    ]);

    return {
      fileName: originalName,
      fileUrl: s3Response.Location,
      thumbnailUrl: s3ThumbResponse.Location,
    };
  } catch (err) {
    console.error(`Error processing ${file?.name}:`, err.message);
    return { fileName: file?.name, error: err.message };
  } finally {
    if (filePath && fs.existsSync(filePath)) {
      try {
        await fs.unlinkSync(filePath);
      } catch {}
    }
    if (thumbnailPath && fs.existsSync(thumbnailPath)) {
      try {
        await fs.unlinkSync(thumbnailPath);
      } catch {}
    }
  }
});


  const uploadedFiles = await Promise.all(uploadPromises);

  const orderGalleryLink = `https://horaservices.com/photo-gallery?folderName=${folderName}&customerId=${customerId}`;
  await OrderModel.updateOne( 
    { order_id: vendorId - 10800 },
    { $set: { orderGalleryLink, orderDriveLink: folderUrl } }
  );

  console.log("Upload completed for vendorId:", vendorId);
  return uploadedFiles;
}

// =================== Route ===================
router.post("/import-drive-folder", async (req, res, next) => {
  try {
    const { folderUrl, vendorId } = req.body;

    if (!folderUrl || !vendorId) {
      return res.status(400).json({
        message: "Folder URL, Vendor ID are required.",
      });
    }

    const folderId = getFolderIdFromUrl(folderUrl);
    if (!folderId) throw new Error("Invalid Google Drive folder URL");

    if (!apiKey) throw new Error("Google Drive API key not configured");

    const order_id = vendorId-10800;

    // Order check
    const order = await OrderModel.findOne({ order_id });
    if (!order) throw new Error("Order not found");

    // Drive public check
    const isPublic = await isFolderPubliclyAccessible(folderId, apiKey);
    if (!isPublic)
      throw new Error("Google Drive folder is not publicly accessible");

    const customerId = order.fromId;
    const phoneNo = order.phone_no;
    const folderName = `${order_id}_${customerId}_${phoneNo}`;
    const fulfillmentDate = order?.order_date;

    let folder = await FolderModel.findOne({ folderName, customerId });

    if (!folder) {
      folder = new FolderModel({
        folderName,
        customerId,
        orderId: vendorId,
        status: "processing",
      });
      await folder.save();
    }
    else {
      await FolderModel.updateOne(
        { _id: folder._id },
        { $set: { status: "processing" } }
      );
    }

    const mainFolderId = folder._id;

    const webLink = `https://horaservices.com/weblink-gallery?galleryId=${encodeURIComponent(folder._id)}`;

    const isLinkAlreadyProvided = order.orderDriveLink === folderUrl;

    let updateFields = {
      orderDriveLink: folderUrl,
    };

    if (!order.orderWebLink) {
      updateFields.orderWebLink = webLink;
    }

    if (order.allDriveLinks && order.allDriveLinks.length > 0) {
      const now = new Date();

      const photoTypes = [
        "rawPhotos",
        "colorCorrectedPhotos",
        "Raw Photos",
        "Color Corrected Photos"
      ];

      const existingPhotoLink = order.allDriveLinks.find(
        item => photoTypes.includes(item.linkType)
      );

      const otherLinks = order.allDriveLinks.filter(
        item => !photoTypes.includes(item.linkType)
      );

      if (existingPhotoLink) {
        const submittedAt = existingPhotoLink.submittedAt || now;

        updateFields.allDriveLinks = [
          ...otherLinks,
          {
            ...existingPhotoLink,
            linkType: "rawPhotos",
            link: folderUrl,
            submittedAt,
            updatedAt: now
          },
          {
            ...existingPhotoLink,
            linkType: "colorCorrectedPhotos",
            link: folderUrl,
            submittedAt,
            updatedAt: now
          }
        ];
      } else {
        updateFields.allDriveLinks = order.allDriveLinks;
      }
    }

    if (!isLinkAlreadyProvided || !order.imageUploadCounts?.driveProvidedAt) {
      updateFields["imageUploadCounts.driveProvidedAt"] = new Date();
    }

    // MongoDB update
    await OrderModel.updateOne(
      { order_id },
      { $set: updateFields }
    );

    const finalWebLink = order.orderWebLink || webLink;

    res.status(201).json({
      message: "Drive link added successfully",
      webLink: finalWebLink,
      phoneNo:phoneNo,
      fulfillmentDate:fulfillmentDate,
      folderName:folderName,
      customerId:customerId,
    });

    axios
      .post(`${process.env.MEDIA_WORKER_URL}/process-drive`, {
        folderUrl,
        order_id,
        customerId,
        phoneNo,
        mainFolderId,
      })
      .catch((err) => {
        console.error(
          "Media worker API call failed:",
          err.response?.data || err.message
        );
      });

  } catch (error) {
    console.error("Drive Upload error:", error);
    if (!res.headersSent) {
      error.isPublic = true;
      next(error);
    }
  }
});

// Function to extract File/Folder ID from any Drive URL
function getDriveIdFromUrl(url) {
  if (!url) return null;

  // Folder patterns: /folders/ID or ?id=ID
  const folderMatch = url.match(/\/folders\/([a-zA-Z0-9_-]+)/) || url.match(/[?&]id=([a-zA-Z0-9_-]+)/);
  if (folderMatch) return { id: folderMatch[1], type: 'folder' };

  // File patterns: /file/d/ID or uc?id=ID or open?id=ID
  const fileMatch = url.match(/\/file\/d\/([a-zA-Z0-9_-]+)/) || url.match(/\/d\/([a-zA-Z0-9_-]+)/);
  if (fileMatch) return { id: fileMatch[1], type: 'file' };

  // Fallback direct ID check (agar raw ID ho)
  if (/^[a-zA-Z0-9_-]{25,}$/.test(url.trim())) {
    return { id: url.trim(), type: 'unknown' };
  }

  return null;
}

// Function to check if File OR Folder is Publicly Accessible
async function isDriveResourcePubliclyAccessible(resourceId, apiKey) {
  try {
    // Drive API v3 - File/Folder GET Endpoint
    const url = `https://www.googleapis.com/drive/v3/files/${resourceId}?key=${apiKey}&fields=id,name,permissions`;
    const response = await axios.get(url);

    // Agar permissions array mil gaya to check karo 'anyone' access hai ya nahi
    const permissions = response.data.permissions || [];
    const isPublic = permissions.some(
      (p) => p.type === 'anyone' || p.role === 'reader'
    );

    // Direct metadata fetch ho raha hai API Key se without 403/401 -> Object Publicly Accessible hai
    return true;
  } catch (error) {
    if (error.response && (error.response.status === 403 || error.response.status === 404)) {
      return false; // Not public or doesn't exist
    }
    console.error("Drive accessibility check error:", error.message);
    return false;
  }
}

const WHATSAPP_TEMPLATE_BY_LINK_TYPE = {
  teaser: "weblink_v4",
  editedPhotos: "edited_photos_v5",
  editedReel: "reel_v5",
  album: "album_v5",
  editedVideos: "editedvideo__photos_v6",
  droneShoot: "editedvideo__photos_v7",
  cinematicVideo:"cinematic_video__photos_v8",
};

router.post("/add-order-drive-link", async (req, res, next) => {
  try {
    const { folderUrl, order_id, allDriveLinks: incomingDriveLinks = [], isRetry = false } = req.body;
    const order = await OrderModel.findOne({ order_id });
    if (!order) throw new Error("Order not found");

    // Sync Raw Photos and Color Corrected Photos
    const photoTypes = [
      "rawPhotos",
      "colorCorrectedPhotos",
      "Raw Photos",
      "Color Corrected Photos"
    ];

    const photoLink = incomingDriveLinks.find(item =>
      photoTypes.includes(item.linkType)
    );

    const allDriveLinks = photoLink
      ? [
        ...incomingDriveLinks.filter(
          item => !photoTypes.includes(item.linkType)
        ),
        { ...photoLink, linkType: "rawPhotos" },
        { ...photoLink, linkType: "colorCorrectedPhotos" }
      ]
      : incomingDriveLinks;



    // Sync Raw Video Clips and Raw Videos
    const videoTypes = ["rawVideoClips", "rawVideos"];

    const videoLink = incomingDriveLinks.find(item =>
      videoTypes.includes(item.linkType)
    );

    const finalDriveLinks = videoLink
      ? [
        ...allDriveLinks.filter(
          item => !videoTypes.includes(item.linkType)
        ),
        { ...videoLink, linkType: "rawVideoClips" },
        { ...videoLink, linkType: "rawVideos" }
      ]
      : allDriveLinks;

    const customerId = order.fromId;
    const orderId = order_id;
    const phoneNo = order.phone_no;

    const eventInvite = await EventinvitesModel.findOne({ orderId: Number(order_id) });
    const eventId = eventInvite ? eventInvite._id : null;

    const isRawLinkNewOrChanged = !order.orderDriveLink || order.orderDriveLink !== folderUrl;

    if (folderUrl?.trim()) {
      const driveInfo = getDriveIdFromUrl(folderUrl);

      if (!driveInfo) {
        return res.status(400).json({
          message: "Invalid Google Drive folder or file URL",
        });
      }

      const isPublic = await isDriveResourcePubliclyAccessible(driveInfo.id, apiKey);

      if (!isPublic) {
        return res.status(400).json({
          message:
            "The Google Drive link is not publicly accessible. Please change its permission to 'Anyone with the link'.",
        });
      }
    }

    if (allDriveLinks.length > 0) {
      for (const item of allDriveLinks) {
        if (!item.link) {
          return res.status(400).json({
            message: `Link is missing for type: ${item.linkType || 'unknown'}`
          });
        }

        const driveInfo = getDriveIdFromUrl(item.link);
        if (!driveInfo) {
          return res.status(400).json({
            message: `Invalid Google Drive URL for '${item.linkType || 'link'}': ${item.link}`
          });
        }

        const isPublic = await isDriveResourcePubliclyAccessible(driveInfo.id, apiKey);
        if (!isPublic) {
          return res.status(400).json({
            message: `The Google Drive link for '${item.linkType}' is not publicly accessible. Please change its permission to 'Anyone with the link'.`,
          });
        }
      }
    }

    const folderName = `${order_id}_${customerId}_${phoneNo}`;

    let folder = await FolderModel.findOne({ folderName, customerId });

    let shortCode = folder?.shortCode;
    if (!shortCode) {
      shortCode = await capsuleGenerateShortCode();
    }

    if (!folder) {
      folder = new FolderModel({
        folderName, customerId, orderId, eventId, status: "processing", shortCode, viewedBy: [
          {
            userId: customerId,
            viewedAt: null
          }
        ] });
      await folder.save();
    }
    else {
      await FolderModel.updateOne(
        { _id: folder._id },
        { $set: { status: "processing" } }
      );
    }
    const shortCodeFolder = await FolderModel.findById(folder._id).lean();

    let capsuleShortLink = `https://horaservices.com/eventcapsule/share/${encodeURIComponent(shortCodeFolder.shortCode)}`;
    let updateFields = {};

    let isAnySubLinkChangedOrNew = false; 

    if (finalDriveLinks.length > 0) {
      const existingLinks = order.allDriveLinks || [];
      const now = new Date();

      const photoTypes = ["rawPhotos", "colorCorrectedPhotos"];

      updateFields.allDriveLinks = finalDriveLinks.map(item => {

        const existingItem = existingLinks.find(
          el => el.linkType === item.linkType
        );
        
        const existingPhotoItem = ["rawPhotos", "colorCorrectedPhotos"].includes(item.linkType)
          ? existingLinks.find(el =>
            ["rawPhotos", "colorCorrectedPhotos"].includes(el.linkType)
          )
          : null;

        const existingVideoItem = ["rawVideoClips", "rawVideos"].includes(item.linkType)
          ? existingLinks.find(el =>
            ["rawVideoClips", "rawVideos"].includes(el.linkType)
          )
          : null;

        if (!existingItem || existingItem.link !== item.link) {
          isAnySubLinkChangedOrNew = true;
        }

        return {
          ...item,
          submittedAt:
            existingItem?.submittedAt ||
            existingPhotoItem?.submittedAt ||
            existingVideoItem?.submittedAt ||
            now,
          updatedAt: now
        };
      });
    }
    let webLink;

    if (folderUrl && folderUrl.trim() !== "") {

      let mainFolderId = folder._id;
       webLink = `https://horaservices.com/weblink-gallery?galleryId=${encodeURIComponent(folder._id)}`;

      updateFields.orderDriveLink = folderUrl;
      updateFields.orderWebLink = webLink;
      updateFields["imageUploadCounts.driveProvidedAt"] = new Date();
      if (isRawLinkNewOrChanged || isRetry === true) {
      axios
        .post(`${process.env.MEDIA_WORKER_URL}/process-drive`, {
          folderUrl,
          order_id,
          customerId,
          phoneNo,
          mainFolderId,
        })
        .catch((err) => {
          console.error(
            "Media worker API call failed for Color Corrected Photos:",
            err.response?.data || err.message
          );
        });
      }
      else {
        console.log("-> Skipping media worker. Link is identical and it's not a retry request.");
      }

      console.log("========== SHEET UPDATE CONDITION ==========");
      console.log("Raw Link Changed:", isRawLinkNewOrChanged);
      console.log("Sub Link Changed:", isAnySubLinkChangedOrNew);
      console.log("Retry:", isRetry);
      console.log("Folder URL Present:", !!folderUrl);

      if (isRawLinkNewOrChanged || isAnySubLinkChangedOrNew || isRetry === true) {
        console.log("-> Changes or Retry detected. Updating Google Sheet...");

        let contentTypesPayload = [];

        const isPhotoType = (type) =>
          ["rawphotos", "colorcorrectedphotos", "raw photos", "color corrected photos"]
            .includes(String(type || "").toLowerCase().trim());

        // Keep all non-photo links unchanged
        const otherLinks = (updateFields.allDriveLinks || []).filter(
          (item) =>
            !isPhotoType(item.linkType) &&
            item.linkType !== "rawVideos"
        );

        // Color Corrected Photos priority
        const colorCorrectedLink = incomingDriveLinks.find((item) =>
          ["colorcorrectedphotos", "color corrected photos"].includes(
            String(item.linkType || "").toLowerCase().trim()
          )
        );

        // Raw Photos fallback
        const rawPhotoLink = incomingDriveLinks.find((item) =>
          ["rawphotos", "raw photos"].includes(
            String(item.linkType || "").toLowerCase().trim()
          )
        );

        const selectedPhotoLink = colorCorrectedLink || rawPhotoLink;

        const formatSheetDate = (date) => {
          const dateObj = new Date(date || new Date());

          const formattedDate = dateObj.toLocaleDateString("en-GB", {
            timeZone: "Asia/Kolkata",
          });

          const formattedTime = dateObj.toLocaleTimeString("en-GB", {
            timeZone: "Asia/Kolkata",
            hour: "2-digit",
            minute: "2-digit",
            hour12: false,
          });

          return `${formattedDate}, ${formattedTime}`;
        };

        // Other links
        contentTypesPayload = otherLinks.map((item) => ({
          linkType: item.linkType,
          link: item.link || "",
          submittedAt: formatSheetDate(item.submittedAt),
        }));

        // Only one photo entry
        if (selectedPhotoLink) {
          const existingPhoto = (updateFields.allDriveLinks || []).find(
            (item) => isPhotoType(item.linkType)
          );

          contentTypesPayload.push({
            linkType: "colorCorrectedPhotos",
            link: selectedPhotoLink.link || "",
            submittedAt: formatSheetDate(
              selectedPhotoLink.submittedAt || existingPhoto?.submittedAt
            ),
          });
        } else if (!updateFields.allDriveLinks?.length) {
          contentTypesPayload.push({
            linkType: "colorCorrectedPhotos",
            link: folderUrl,
            submittedAt: formatSheetDate(new Date()),
          });
        }

        const formattedPhoneNo = String(phoneNo)
          .replace(/\s+/g, "")     // remove spaces
          .replace(/-/g, "")       // remove dashes
          .replace(/^\+/, "");     // remove leading +

        const customerNumber = formattedPhoneNo.startsWith("91")
          ? `+${formattedPhoneNo}`
          : `+91${formattedPhoneNo}`;

        const googlePayload = {
          targetSheet: "photography_drivelink",

          rawOrderId:String(Number(order_id)),
          orderId: String(Number(order_id) + 10800),
          orderFulfilmentDate: order?.order_date
            ? new Date(order.order_date).toLocaleDateString("en-GB")
            : "N/A",

          customerNumber: `="${customerNumber}"`,
          service: "Photography",
          driveLink: folderUrl,
          webLink: capsuleShortLink,

          contentTypes: contentTypesPayload
        };


        console.log("\n========== GOOGLE SHEET REQUEST START ==========");

        console.log("Target Sheet:", googlePayload.targetSheet);
        console.log("Raw Order ID:", googlePayload.rawOrderId);
        console.log("Sheet Order ID (+10800):", googlePayload.orderId);
        console.log("Order Date:", googlePayload.orderFulfilmentDate);
        console.log("Content Types:", googlePayload.contentTypes.map(item => item.linkType));
        console.log("Total Drive Links:", googlePayload.contentTypes.length);
        console.log("Main Drive Link Present:", !!googlePayload.driveLink);
        console.log("Web Link Present:", !!googlePayload.webLink);

        try {
          const sheetResponse = await axios.post(
            `https://script.google.com/macros/s/${deploymentId}/exec`,
            googlePayload,
            {
              headers: {
                "Content-Type": "application/json"
              }
            }
          );

          console.log("\n========== GOOGLE SHEET RESPONSE ==========");
          console.log("HTTP Status:", sheetResponse.status);
          console.log("Response Data:", sheetResponse.data);

          if (sheetResponse.data?.status === "success") {
            console.log("✅ GOOGLE SHEET DATA SENT SUCCESSFULLY");
          } else {
            console.error("❌ GOOGLE SCRIPT RETURNED ERROR:", sheetResponse.data);
          }

        } catch (err) {
          console.error("\n========== GOOGLE SHEET API ERROR ==========");
          console.error("Error Message:", err.message);
          console.error("HTTP Status:", err.response?.status);
          console.error("Error Response:", err.response?.data);
        }

        console.log("========== GOOGLE SHEET REQUEST END ==========\n");


      }
      }

    const existingLinks = order.allDriveLinks || [];

    const changedLinksForWhatsApp = finalDriveLinks.filter(item => {
      const templateName = WHATSAPP_TEMPLATE_BY_LINK_TYPE[item.linkType];

      if (!templateName || !item.link) return false;

      const existingItem = existingLinks.find(
        el => el.linkType === item.linkType
      );

      if (existingItem?.link === item.link) {
        return false;
      }

      return true;
    });


    await OrderModel.updateOne({ order_id }, { $set: updateFields });

    if (changedLinksForWhatsApp.length > 0) {
      setImmediate(async () => {
        for (const item of changedLinksForWhatsApp) {
          try {
            const templateName =
              WHATSAPP_TEMPLATE_BY_LINK_TYPE[item.linkType];

            const result = await sendWhatsApp(
              phoneNo,
              templateName,
              item.link,
              Number(order_id) + 10800
            );

            console.log(
              `WhatsApp ${item.linkType}:`,
              result ? "API SUCCESS" : "API FAILED"
            );
            
          } catch (err) {
            console.error(
              `WhatsApp failed for ${item.linkType}:`,
              err.message
            );
          }
        }
      });
    }

    res.status(201).json({
      message: "Drive link added successfully",
      webLink,
    });

  } catch (error) {
    console.error("add-order-drive-link error:", error.message);
    error.isPublic = true;
    next(error);
  }
});

router.post("/update-google-sheet", async (req, res, next) => {
  try {
    let updatedPhoneNumber = req.body.phone;
    if (!updatedPhoneNumber.startsWith("+91")) {
      updatedPhoneNumber = `+91${updatedPhoneNumber}`;
    }
    let payload = {
      ...req.body,
      phone: updatedPhoneNumber,
    };
    const googleResp = await axios.post(
      "https://script.google.com/macros/s/AKfycbygkJKWyvk4xBpU0CZwoyCBL05v_W7kzwHb-wGOvWvzaoEVhulMfQRLatrT4FG1HPzl/exec",
      payload,
      {
        headers: { "Content-Type": "application/json" },
      }
    );

    res.json(googleResp.data); // axios se data direct milega
  } catch (err) {
    console.error("Google Sheet update error:", err.message);
    error.isPublic = true;
    next(error);
  }
});

// Script That written in google sheet create script section for sync

// function doPost(e) {
//   try {
//     const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName("Photography Order");
//     const data = JSON.parse(e.postData.contents);  // frontend/backend से भेजा गया JSON

//     sheet.appendRow([
//       data.orderIdDb,
//       data.orderIdCustomer,
//       data.phone,
//       data.fulfillmentDate,
//       data.services,
//       data.driveLink,
//       data.horaWebLink
//     ]);

//     return ContentService.createTextOutput(
//       JSON.stringify({ status: "success", rowAdded: true })
//     ).setMimeType(ContentService.MimeType.JSON);
//   } catch (err) {
//     return ContentService.createTextOutput(
//       JSON.stringify({ status: "error", message: err.message })
//     ).setMimeType(ContentService.MimeType.JSON);
//   }
// }

module.exports = router;
