const express = require("express");
const mongoose = require("mongoose");
const FolderModel = require("./../models/folder"); // Import the Folder model
const TemplateMaster = require("../models/uploadEventTemplate");
const {
  upload,
  uploadFileToS3,
  generateThumbnail,
} = require("../store/multerS3Config");
const router = express.Router();
const fs = require("fs");
const AWS = require("aws-sdk");
const path = require("path");
const sharp = require("sharp");
const WebLink = require("../models/weblink-images");
const multer = require("multer");
const UserModel = require("../models/user")

sharp.concurrency(1);
sharp.cache(false);

// AWS S3 Configuration
const s3 = new AWS.S3({
  accessKeyId: process.env.AWS_ACCESS_KEY_ID,
  secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
  region: process.env.AWS_REGION,
});

// Create a folder (POST /api/folders)
router.post("/CreateFolder", async (req, res, next) => {
  try {
    const { folderName, customerId, vendorId } = req.body;

    // Validate request
    if (!folderName || !customerId) {
      return res
        .status(400)
        .json({ message: "Folder Name and Customer ID are required" });
    }

    // Check for duplicate folder
    const existingFolder = await FolderModel.findOne({
      folderName,
      customerId,
    });

    if (existingFolder) {
      return res.status(400).json({
        message: `Folder with the name '${folderName}' already exists for this customer.`,
      });
    }

    // Create and save folder
    const folder = new FolderModel({ folderName, customerId, vendorId });
    await folder.save();

    res.status(201).json({ message: "Folder created successfully.", folder });
  } catch (error) {
    error.isPublic = true;
    next(error);
  }
});

// Delete a folder (DELETE /api/photo/DeleteFolder)
router.post("/DeleteFolder", async (req, res, next) => {
  try {
    const { folderName } = req.body;
    const { customerId } = req.body; // assuming customerId is needed to validate the request

    // Validate request
    if (!folderName || !customerId) {
      return res
        .status(400)
        .json({ message: "Folder Name and Customer ID are required" });
    }

    // Check if the folder exists for the given customerId
    const folder = await FolderModel.findOne({ folderName, customerId });
    if (!folder) {
      return res.status(404).json({
        message: `Folder with the name '${folderName}' not found for this customer.`,
      });
    }

    // Delete the folder
    await FolderModel.deleteOne({ folderName, customerId });

    res
      .status(200)
      .json({ message: `Folder '${folderName}' deleted successfully.` });
  } catch (error) {
    error.isPublic = true;
    next(error);
  }
});

router.post("/DeleteFolder", async (req, res, next) => {
  try {
    const { folderName, customerId, vendorId } = req.body;

    // Validate request
    if (!folderName || !customerId) {
      return res
        .status(400)
        .json({ message: "Folder Name and Customer ID are required" });
    }

    // Check if the folder exists for the given customerId and vendorId
    const query = { folderName, customerId };
    if (vendorId) {
      query.vendorId = vendorId;
    }

    const folder = await FolderModel.findOne(query);
    if (!folder) {
      return res.status(404).json({
        message: `Folder with the name '${folderName}' not found for this customer.`,
      });
    }

    // Delete folder from MongoDB
    await FolderModel.deleteOne(query);

    // Delete folder from S3
    let s3FolderPath = `${folderName}_${customerId}`;
    if (vendorId) {
      s3FolderPath += `_${vendorId}`;
    }
    s3FolderPath += "/";

    // List all objects in the folder
    const listParams = {
      Bucket: process.env.AWS_S3_BUCKET_NAME, // Replace with your bucket name
      Prefix: s3FolderPath,
    };

    const listedObjects = await s3.listObjectsV2(listParams).promise();

    if (listedObjects.Contents.length > 0) {
      const deleteParams = {
        Bucket: process.env.AWS_S3_BUCKET_NAME,
        Delete: {
          Objects: listedObjects.Contents.map((obj) => ({ Key: obj.Key })),
        },
      };

      await s3.deleteObjects(deleteParams).promise();
    }

    res.status(200).json({
      message: `Folder '${folderName}' deleted successfully from both database and S3.`,
    });
  } catch (error) {
    error.isPublic = true;
    next(error);
  }
});

// Update folder name (PUT /api/folders/:folderName)
router.post("/UpdateFolder", async (req, res, next) => {
  try {
    const { folderName } = req.body; // Old folder name from the URL
    const { newFolderName, customerId } = req.body; // New folder name and customerId from request body

    // Validate request
    if (!newFolderName || !customerId) {
      return res
        .status(400)
        .json({ message: "New Folder Name and Customer ID are required" });
    }

    // Check if the folder exists for the given customerId
    const folder = await FolderModel.findOne({ folderName, customerId });
    if (!folder) {
      return res.status(404).json({
        message: `Folder with the name '${folderName}' not found for this customer.`,
      });
    }

    // Check if a folder with the new name already exists for the same customer
    const existingFolder = await FolderModel.findOne({
      folderName: newFolderName,
      customerId,
    });
    if (existingFolder) {
      return res.status(400).json({
        message: `Folder with the name '${newFolderName}' already exists for this customer.`,
      });
    }

    // Update the folder name
    folder.folderName = newFolderName;
    await folder.save();

    res
      .status(200)
      .json({ message: `Folder name updated successfully.`, folder });
  } catch (error) {
    error.isPublic = true;
    next(error);
  }
});

// Get all folders by customerId (GET /api/folders/:customerId)
router.get("/GetFoldersByCustomerId/:customerId", async (req, res, next) => {
  try {
    const { customerId } = req.params;

    // Validate request
    if (!customerId) {
      return res.status(400).json({ message: "Customer ID is required" });
    }

    // Find all folders for the given customerId
    const folders = await FolderModel.find({ customerId });

    if (folders.length === 0) {
      return res.status(404).json({
        message: `No folders found for customer with ID '${customerId}'`,
      });
    }

    res
      .status(200)
      .json({ message: "Folders retrieved successfully.", folders });
  } catch (error) {
    error.isPublic = true;
    next(error);
  }
});

router.post("/upload", upload.array("files", 300), async (req, res, next) => {
  try {
    const { folderName, customerId, vendorId, phoneNo } = req.body;

    if (!folderName || !customerId) {
      return res
        .status(400)
        .json({ message: "Folder Name and Customer ID are required." });
    }

    if (!req.files || req.files.length === 0) {
      return res.status(400).json({ message: "No files were uploaded." });
    }

    let folderPath = vendorId
      ? `${folderName}_${customerId}_${vendorId}`
      : `${folderName}_${customerId}`;

    const uploadPromises = req.files.map(async (file) => {
      try {
        const filePath = file.path;
        const fileName = file.filename;

        const thumbnailPath = `${filePath.replace(
          /\.(png|jpeg|jpg)$/i,
          "",
        )}_thumbnail.webp`;

        console.log(
          `Processing file: ${fileName} at ${new Date().toLocaleTimeString()}`,
        );

        // Generate thumbnail
        const thumbnailPromise = generateThumbnail(filePath, thumbnailPath);

        // Upload original file
        const s3UploadPromise = uploadFileToS3(
          filePath,
          fileName,
          folderPath,
          phoneNo,
        );

        await thumbnailPromise;

        // Upload thumbnail
        const thumbFileName = `thumb_${fileName.replace(
          /\.(png|jpeg|jpg)$/i,
          "",
        )}.webp`;

        const s3ThumbPromise = uploadFileToS3(
          thumbnailPath,
          thumbFileName,
          folderPath,
          phoneNo,
        );

        const [s3Response, s3ThumbResponse] = await Promise.all([
          s3UploadPromise,
          s3ThumbPromise,
        ]);

        // Remove local temp files
        fs.unlinkSync(filePath);
        fs.unlinkSync(thumbnailPath);

        return {
          fileName: file.originalname,
          fileUrl: s3Response.Location,
          s3Key: s3Response.Key,
          thumbnailUrl: s3ThumbResponse.Location,
          thumbnailKey: s3ThumbResponse.Key,
        };
      } catch (error) {
        console.error(`Error processing ${file.filename}:`, error);
        return { fileName: file.originalname, error: error.message };
      }
    });

    const uploadedFiles = await Promise.all(uploadPromises);

    res.status(201).json({
      message: "Files uploaded successfully.",
      files: uploadedFiles,
    });
  } catch (error) {
    console.error("Upload error:", error);
    error.isPublic = true;
    next(error);
  }
});

router.get("/thumbnailsWithinProject", async (req, res, next) => {
  try {
    const { folderName, galleryId, subFolderId, page, limit } = req.query;

    if (!folderName && !galleryId) {
      return res.status(400).json({
        message: "Either folderName or galleryId is required.",
      });
    }

    const queryFilter = {};

    if (galleryId) {
      queryFilter._id = galleryId;
    } else if (folderName) {
      const folderNames = folderName.split(",").map((name) => name.trim());
      queryFilter.folderName = { $in: folderNames };
    }

    const folders = await FolderModel.find(queryFilter).lean();
    if (!folders.length) {
      return res.status(404).json({
        message: "No folders found.",
      });
    }

    const userIds = folders.flatMap(f =>
      (f.viewedBy || []).map(item => item.userId ? String(item.userId) : String(item))
    );

    const uniqueUserIds = [...new Set(userIds)];

    const users = await UserModel.find({
      _id: { $in: uniqueUserIds }
    })
      .select("_id name firstName lastName phone avatar")
      .lean();

    const userMap = {};
    users.forEach(u => {
      userMap[String(u._id)] = u;
    });

    const enrichedFolders = folders.map(folder => ({
      ...folder,

      subFolders: (folder.subFolders || []).map(subFolder => {
        const { embedding, ...rest } = subFolder;
        return rest;
      }),

      guestDetails: (folder.viewedBy || []).map(item => {
        const userId = item.userId ? String(item.userId) : String(item);

        return userMap[userId] || {
          _id: userId,
          name: "Unknown User",
          phone: "",
          avatar: ""
        };
      }),
    }));

    const folderIds = folders.map((f) => f._id);

    let query = {
      mainFolderId: { $in: folderIds },
      $or: [
        { status: "done" },
        { status: { $exists: false } }
      ]
    };

    if (subFolderId) {
      query.folderIds = { $in: [subFolderId] };
    }

    const hasPagination = page && limit;
    let imagesQuery = WebLink.find(query).sort({ createdAt: -1 });
    let totalCount = 0;
    let pageNumber, limitNumber;

    if (hasPagination) {
      pageNumber = parseInt(page);
      limitNumber = parseInt(limit);
      const skip = (pageNumber - 1) * limitNumber;

      totalCount = await WebLink.countDocuments(query);

      imagesQuery = imagesQuery.skip(skip).limit(limitNumber);
    }

    const images = await imagesQuery.lean();

    const thumbnails = images.map((img) => ({
      ...img,
    }));

    /* =========================
           Final Response
        ========================= */
    const responsePayload = {
      folders: enrichedFolders,
      thumbnails
    };

    if (hasPagination) {
      responsePayload.pagination = {
        currentPage: pageNumber,
        totalPages: Math.ceil(totalCount / limitNumber),
        totalItems: totalCount,
        limit: limitNumber,
      };
    }

    res.status(200).json(responsePayload);
  } catch (error) {
    console.error("Error fetching thumbnails:", error);
    error.isPublic = true;
    next(error);
  }
});

router.get("/originalImage", async (req, res, next) => {
  try {
    const { thumbnailKey } = req.query;

    if (!thumbnailKey) {
      return res.status(400).json({ message: "Thumbnail key is required." });
    }

    // Extract base file name (remove the 'thumb_' prefix and .webp extension)
    const baseKey = thumbnailKey.replace("/thumb_", "/").replace(/\.webp$/, "");

    // List objects in the same folder
    const params = {
      Bucket: process.env.S3_BUCKET_NAME,
      Prefix: baseKey, // list all variations of the image
    };

    const data = await s3.listObjectsV2(params).promise();
    const Contents = data.Contents || [];

    if (!Contents.length) {
      return res.status(404).json({ message: "Original image not found" });
    }

    // Find the original image (skip the .webp one)
    const originalFile = Contents.find((file) => !file.Key.endsWith(".webp"));

    if (!originalFile) {
      return res.status(404).json({ message: "Original image not found" });
    }

    // Construct the original image URL
    const originalImageUrl = `https://${process.env.S3_BUCKET_NAME}.s3.${process.env.AWS_REGION}.amazonaws.com/${originalFile.Key}`;

    return res.status(200).json({ originalImageUrl });
  } catch (error) {
    console.error("Error fetching original image:", error);
    error.isPublic = true;
    next(error);
  }
});

router.post("/deleteImage", async (req, res, next) => {
  try {
    const { thumbnailKey } = req.body;

    if (!thumbnailKey) {
      return res.status(400).json({ message: "Thumbnail key is required." });
    }

    // Derive the original image key
    const originalKey = thumbnailKey
      .replace("/thumb_", "/")
      .replace(/_thumbnail\.webp$|\.webp$/i, "");

    const objectsToDelete = [{ Key: thumbnailKey }, { Key: originalKey }];

    const params = {
      Bucket: process.env.S3_BUCKET_NAME,
      Delete: {
        Objects: objectsToDelete,
      },
    };

    const deleteResponse = await s3.deleteObjects(params).promise();

    res.status(200).json({
      message: "Thumbnail and original image deleted successfully.",
      deleted: deleteResponse.Deleted,
      errors: deleteResponse.Errors,
    });
  } catch (error) {
    console.error("Error deleting image pair:", error);
    error.isPublic = true;
    next(error);
  }
});

const uploadToS3 = (filePath, fileName, folder, contentType) => {
  const fileContent = fs.readFileSync(filePath);
  const params = {
    Bucket: process.env.S3_BUCKET_NAME,
    Key: `${folder}/${fileName}`,
    Body: fileContent,
    ContentType: contentType,
  };

  return s3.upload(params).promise();
};

async function deleteFromS3(key) {
  if (!key) return;
  const params = {
    Bucket: process.env.S3_BUCKET_NAME,
    Key: key,
  };
  await s3.deleteObject(params).promise();
}

// Template local upload
const templateUploadPath = path.join(__dirname, "../uploads/templates");

// Ensure directory exists
if (!fs.existsSync(templateUploadPath)) {
  fs.mkdirSync(templateUploadPath, { recursive: true });
}

const templateMulter = multer({
  storage: multer.diskStorage({
    destination: function (req, file, cb) {
      let uploadPath;

      if (file.fieldname === "bgImage" || file.fieldname === "bgVideo") {
        uploadPath = path.join(
          __dirname,
          "../uploads/templates"
        );
      } else {
        uploadPath = path.join(__dirname, "../uploads");
      }

      // Ensure folder exists
      if (!fs.existsSync(uploadPath)) {
        fs.mkdirSync(uploadPath, { recursive: true });
      }

      cb(null, uploadPath);
    },

    filename: function (req, file, cb) {
      const ext = path.extname(file.originalname);

      const baseName = path
        .basename(file.originalname, ext)
        .replace(/\s+/g, "-")
        .replace(/[^a-zA-Z0-9-_]/g, "");

      // Unique filename
      cb(null, `${Date.now()}-${baseName}${ext}`);
    },
  }),
  
  limits: { fileSize: 100 * 1024 * 1024 }, // 100MB (bgVideo ke liye)
  fileFilter: (req, file, cb) => {
    if (
      file.fieldname === "bgVideo" &&
      !file.mimetype.startsWith("video/") &&
      !/\.mp4$/i.test(file.originalname)
    ) {
      return cb(new Error("bgVideo must be an mp4 video"));
    }
    cb(null, true);
  },
});
// Upload new templates
router.post(
  "/upload-template",
  templateMulter.fields([
    { name: "previewImage", maxCount: 1 },
    { name: "bgImage", maxCount: 1 },
    { name: "bgVideo", maxCount: 1 },
  ]),
  async (req, res, next) => {
    let previewFilePath = null;
    let webpPath = null;
    let bgFilePath = null;

    try {
      const { category, ...configs } = req.body;
      const previewFile = req.files?.previewImage?.[0];
      const bgFile = req.files?.bgImage?.[0];
      const bgVideoFile = req.files?.bgVideo?.[0];

      if (!previewFile || !category) {
        return res.status(400).json({
          message: "previewImage and category are required",
        });
      }

      previewFilePath = previewFile.path;
      if (bgFile) bgFilePath = bgFile.path;

      const mime = previewFile.mimetype;
      const isAnimated = mime === "image/gif" || mime.startsWith("video/");
      const folder = `templates/${category}`;

      let previewUrl, previewKey;

      // === Preview File Handling ===
      if (isAnimated) {
        const uploadResult = await uploadToS3(
          previewFilePath,
          previewFile.filename,
          folder,
          mime
        );
        previewUrl = uploadResult.Location;
        previewKey = uploadResult.Key;
      } else {
        const previewOriginalName = path.parse(previewFile.originalname).name;
        webpPath = `${previewFilePath}.webp`;

        await sharp(previewFilePath).webp({ quality: 85 }).toFile(webpPath);

        const webpFileName = `${previewOriginalName}.webp`;
        const webpUpload = await uploadToS3(
          webpPath,
          webpFileName,
          folder,
          "image/webp"
        );

        previewUrl = webpUpload.Location;
        previewKey = webpUpload.Key;
      }

      // === Background File ===
      if (bgFile) {
        configs.bgImageName = bgFile.filename;
      }

      // === Background Video (mp4) ===
      // client ka bheja naam use nahi karte: server ka unique filename hi save hota hai
      configs.bgVideoName = bgVideoFile ? bgVideoFile.filename : "";

      // Save to Database
      const savedTemplate = await TemplateMaster.create({
        fileName: previewFile.originalname,
        webpUrl: previewUrl,
        s3WebpKey: previewKey,
        category,
        configs,
        isVideo: mime.startsWith("video/"),     // true only for real videos
        isAnimated: isAnimated,                 // GIF + Video ke liye
        mimeType: mime
      });

      // === Safe Cleanup with delay ==a=
      setTimeout(() => {
        try {
          if (previewFilePath && fs.existsSync(previewFilePath)) {
            fs.unlinkSync(previewFilePath);
          }
          if (webpPath && fs.existsSync(webpPath)) {
            console.log('%c [ webpPath ]', 'font-size:13px; background:pink; color:#bf2c9f;', webpPath)
            fs.unlinkSync(webpPath);
          }
          // if (bgFilePath && fs.existsSync(bgFilePath)) {
          //   fs.unlinkSync(bgFilePath);
          // }
        } catch (cleanupErr) {
          console.warn("Cleanup warning:", cleanupErr.message);
        }
      }, 1000);

      res.status(201).json({
        message: "Template uploaded successfully",
        template: savedTemplate,
      });

    } catch (error) {
      console.error("Upload template error:", error);
      error.isPublic = true;
      next(error);
    }
  }
);

// Update event templates
router.put(
  "/update-template/:id",
  templateMulter.fields([
    { name: "previewImage", maxCount: 1 },
    { name: "bgImage", maxCount: 1 },
    { name: "bgVideo", maxCount: 1 },
  ]),
  async (req, res, next) => {
    let previewFilePath = null;
    let webpPath = null;
    let bgFilePath = null;

    try {
      const { id } = req.params;
      const { category, ...newConfigsFromBody } = req.body;

      const previewFile = req.files?.previewImage?.[0];
      const bgFile = req.files?.bgImage?.[0];
      const bgVideoFile = req.files?.bgVideo?.[0];
      // Validate Template
      const template = await TemplateMaster.findById(id);
      if (!template) {
        return res.status(404).json({
          success: false,
          message: "Template not found",
        });
      }

      const updateData = {};
      // Update Category
      if (category) {
        updateData.category = category;
      }
      // Update Config Fields
      Object.keys(newConfigsFromBody).forEach((key) => {
        updateData[`configs.${key}`] = newConfigsFromBody[key];
      });

      // Preview Image Update
      if (previewFile) {
        previewFilePath = previewFile.path;
        if (!fs.existsSync(previewFilePath)) {
          throw new Error("Preview image upload failed");
        }

        const mime = previewFile.mimetype;
        const isAnimated =
          mime === "image/gif" || mime.startsWith("video/");

        // Delete old S3 file
        if (template.s3WebpKey) {
          try {
            await deleteFromS3(template.s3WebpKey);
          } catch (deleteErr) {
            console.warn(
              "Failed to delete old preview:",
              deleteErr.message
            );
          }
        }

        const folder = `templates/${category || template.category}`;
        let previewUrl;
        let previewKey;

        // GIF / VIDEO
        if (isAnimated) {
          const uniqueFileName = `${Date.now()}-${
            previewFile.filename
          }`;

          const uploadResult = await uploadToS3(
            previewFilePath,
            uniqueFileName,
            folder,
            mime
          );

          previewUrl = uploadResult.Location;
          previewKey = uploadResult.Key;
        }

        // NORMAL IMAGE
        else {
          const previewOriginalName = path.parse(
            previewFile.originalname
          ).name;

          webpPath = `${previewFilePath}.webp`;

          await sharp(previewFilePath)
            .webp({ quality: 85 })
            .toFile(webpPath);

          if (!fs.existsSync(webpPath)) {
            throw new Error("WebP conversion failed");
          }

          const webpFileName = `${Date.now()}-${previewOriginalName}.webp`;

          const webpUpload = await uploadToS3(
            webpPath,
            webpFileName,
            folder,
            "image/webp"
          );

          previewUrl = webpUpload.Location;
          previewKey = webpUpload.Key;
        }

        updateData.fileName = previewFile.originalname;
        updateData.webpUrl = previewUrl;
        updateData.s3WebpKey = previewKey;
        updateData.isVideo = mime.startsWith("video/");
        updateData.isAnimated = isAnimated;
        updateData.mimeType = mime;
      }

      // Background Image Update
      if (bgFile) {
        bgFilePath = bgFile.path;
        // Ensure uploaded properly
        if (!fs.existsSync(bgFilePath)) {
          throw new Error(
            "Background image was not uploaded properly"
          );
        }

        // Delete old bg image ONLY if exists
        if (template.configs?.bgImageName) {
          const oldBgPath = path.join(
            templateUploadPath,
            template.configs.bgImageName
          );

          console.log("Old BG Path:", oldBgPath);

          if (fs.existsSync(oldBgPath)) {
            try {
              fs.unlinkSync(oldBgPath);
              console.log("Old background deleted");
            } catch (deleteErr) {
              console.warn(
                "Old bg delete failed:",
                deleteErr.message
              );
            }
          } else {
            console.log("Old background not found");
          }
        }

        // Save new bg image name
        updateData["configs.bgImageName"] = bgFile.filename;
      }

      // Background Video Update (mp4)
      const removeOldVideoFile = (name) => {
        if (!name) return;
        const oldVideoPath = path.join(templateUploadPath, path.basename(name));
        try {
          if (fs.existsSync(oldVideoPath)) fs.unlinkSync(oldVideoPath);
        } catch (deleteErr) {
          console.warn("Old bg video delete failed:", deleteErr.message);
        }
      };

      if (bgVideoFile) {
        // naya video aaya
        if (!fs.existsSync(bgVideoFile.path)) {
          throw new Error("Background video was not uploaded properly");
        }
        removeOldVideoFile(template.configs?.bgVideoName);
        updateData["configs.bgVideoName"] = bgVideoFile.filename;
      } else if (newConfigsFromBody.bgVideoName === "") {
        // builder mein "Remove video" dabaya (ya template mein video thi hi nahi)
        removeOldVideoFile(template.configs?.bgVideoName);
        updateData["configs.bgVideoName"] = "";
      } else if (template.configs?.bgVideoName) {
        // video nahi badli: client ke bheje naam par bharosa nahi, DB wala naam hi rakho
        updateData["configs.bgVideoName"] = template.configs.bgVideoName;
      } else {
        delete updateData["configs.bgVideoName"];
      }

      // Final DB Update
      const updatedTemplate =
        await TemplateMaster.findByIdAndUpdate(
          id,
          { $set: updateData },
          {
            new: true,
            runValidators: true,
          }
        );

      // Cleanup Temp Files
      setTimeout(() => {
        try {
          if (
            previewFilePath &&
            fs.existsSync(previewFilePath)
          ) {
            fs.unlinkSync(previewFilePath);
          }

          if (webpPath && fs.existsSync(webpPath)) {
            fs.unlinkSync(webpPath);
          }

        } catch (cleanupErr) {
          console.warn(
            "Cleanup warning:",
            cleanupErr.message
          );
        }
      }, 1000);

      return res.status(200).json({
        success: true,
        message: "Template updated successfully",
        template: updatedTemplate,
      });
    } catch (error) {
    error.isPublic = true;
    next(error);
    }
  }
);

// Get all templates (limited fields)
router.get("/templates", async (req, res, next) => {
  try {
    const { category, page, limit } = req.query;
    const paginate = Boolean(page && limit);
    const filter = {};

    if (category) {
      // capital / aage-peeche space ka fark na pade
      const safe = String(category).trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      filter.category = { $regex: `^\\s*${safe}\\s*$`, $options: "i" };
    }

    let query;
    if (paginate) {
      filter.isDisabled = { $ne: true };
      const pageNumber = Math.max(1, parseInt(page, 10) || 1);
      const limitNumber = Math.min(50, Math.max(1, parseInt(limit, 10) || 6));

      query = TemplateMaster.find(filter)
        .select("-configs.jsCode -configs.cssCode") // list me bhaari code nahi chahiye
        .sort({ createdAt: -1, _id: -1 }) // _id: pages me repeat / skip na ho
        .skip((pageNumber - 1) * limitNumber)
        .limit(limitNumber);
    } else {
      query = TemplateMaster.find(
        filter,
        "_id webpUrl isDisabled category configs templateSize",
      ).sort({ createdAt: -1 });
    }

    res.status(200).json({ templates: await query.lean() });
  } catch (error) {
    console.error("Error fetching templates:", error);
    error.isPublic = true;
    next(error);
  }
});

// Get single template by ID (full data)
router.get("/templates/:id", async (req, res, next) => {
  try {
    const { id } = req.params;

    if (!mongoose.isValidObjectId(id)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid template ID" });
    }

    const template = await TemplateMaster.findById(id);

    if (!template) {
      return res
        .status(404)
        .json({ success: false, message: "Template not found" });
    }

    return res.status(200).json({ success: true, template });
  } catch (error) {
    console.error("Error fetching template by ID:", error);
    error.isPublic = true;
    next(error);
  }
});

// Get templates by category
router.get("/templates/category/:category", async (req, res, next) => {
  const { category } = req.params;
  try {
    const templates = await TemplateMaster.find({ category }).sort({
      createdAt: -1,
    });
    res.status(200).json({ templates });
  } catch (error) {
    console.error("Error fetching templates by category:", error);
    error.isPublic = true;
    next(error);
  }
});

// Delete image from S3 by key
router.post("/delete-image-by-key", async (req, res, next) => {
  try {
    const { key } = req.body;

    if (!key) {
      return res
        .status(400)
        .json({ success: false, message: "Image key is required" });
    }

    await deleteFromS3(key);

    return res.status(200).json({
      success: true,
      message: `Image deleted successfully from S3 (key: ${key})`,
    });
  } catch (error) {
    console.error("Error deleting from S3:", error);
    error.isPublic = true;
    next(error);
  }
});

module.exports = router;