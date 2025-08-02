const dotenv = require("dotenv");
dotenv.config();
const express = require("express");
const cors = require("cors");

const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);
const {
  MongoClient,
  ServerApiVersion,
  ObjectId,
  ChangeStream,
} = require("mongodb");

var admin = require("firebase-admin");

var serviceAccount = require("./blood-donation-service-key.json");

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
});

// const serviceAccount = require("./admin-key.json");

const app = express();
const PORT = process.env.PORT || 5000;

// Middleware
app.use(cors());
app.use(express.json());

// MongoDB Connection
const client = new MongoClient(process.env.MONGODB_URI, {
  serverApi: {
    version: ServerApiVersion.v1,
    strict: true,
    deprecationErrors: true,
  },
});

const verifyFirebaseToken = async (req, res, next) => {
  const authHeader = req.headers.authorization;
  console.log("🚀 ~ verifyFirebaseToken ~ authHeader:", authHeader);

  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({ message: "Unauthorized: No token provided" });
  }

  const idToken = authHeader.split(" ")[1];

  try {
    const decodedToken = await admin.auth().verifyIdToken(idToken);
    req.firebaseUser = decodedToken; // You can access user info like uid, email, etc.
    next();
  } catch (error) {
    return res
      .status(401)
      .json({ message: "Unauthorized: Invalid token from catch" });
  }
};

async function run() {
  try {
    // await client.connect();
    const db = client.db("bloodDonationDB");
    const userCollection = db.collection("users");
    const districtCollection = db.collection("district");
    const upazilaCollection = db.collection("upazila");
    const fundCollection = db.collection("payment");
    const donationRequests = db.collection("requests");

    const verifyAdmin = async (req, res, next) => {
      const user = await userCollection.findOne({
        email: req.firebaseUser.email,
      });

      if (user.role === "admin") {
        next();
      } else {
        res.status(403).send({ msg: "unauthorized" });
      }
    };

    // GET all districts
    app.get("/api/districts", async (req, res) => {
      const districts = await districtCollection.find().toArray();
      res.json(districts);
    });

    // GET upazilas by district id
    app.get("/api/upazilas/:districtId", async (req, res) => {
      const { districtId } = req.params;
      const upazilas = await upazilaCollection
        .find({ district_id: districtId })
        .toArray();
      res.json(upazilas);
    });

    // POST new user
    app.post("/api/users", async (req, res) => {
      const user = req.body;
      const result = await userCollection.insertOne(user);
      res.json(result);
    });

    // GET donors based on filters
    app.get("/api/donors/search", async (req, res) => {
      const { bloodGroup, district, upazila } = req.query;
      if (!bloodGroup || !district || !upazila) {
        return res.status(400).json({ message: "All fields are required" });
      }
      try {
        const query = {
          bloodGroup,
          district: { $regex: new RegExp(`^${district}$`, "i") },
          upazila: { $regex: new RegExp(`^${upazila}$`, "i") },
          role: "donor",
          status: "approved",
        };
        console.log("🔍 Searching with query:", query);
        const donors = await userCollection.find(query).toArray();
        console.log("✅ Donors found:", donors.length);
        res.json(donors);
      } catch (error) {
        console.error("❌ Error searching donors:", error);
        res.status(500).json({ message: "Internal server error" });
      }
    });

    // Store Fund Info
    // POST route to save donation
    app.post("/funds", async (req, res) => {
      try {
        const { amount, user } = req.body;
        if (!amount || !user || !user.name || !user.email) {
          return res.status(400).json({ message: "Invalid input data" });
        }
        // Create Stripe PaymentIntent (amount in poisha)
        const paymentIntent = await stripe.paymentIntents.create({
          amount: Math.round(amount * 100),
          currency: "bdt",
          payment_method_types: ["card"],
        });
        // Save to DB immediately (like before)
        const donationData = {
          name: user.name,
          email: user.email,
          amount,
          date: new Date(),
        };
        await fundCollection.insertOne(donationData);
        // Send clientSecret to frontend
        res.send({ clientSecret: paymentIntent.client_secret });
      } catch (error) {
        console.error("Payment Intent Error:", error);
        res.status(500).json({ error: "Failed to process donation" });
      }
    });

    // Paginated GET /funds
    app.get("/funds", async (req, res) => {
      const page = parseInt(req.query.page) || 1;
      const limit = parseInt(req.query.limit) || 5;
      const skip = (page - 1) * limit;

      const total = await fundCollection.countDocuments();
      const funds = await fundCollection
        .find()
        .sort({ date: -1 })
        .skip(skip)
        .limit(limit)
        .toArray();
      res.json({ total, funds });
    });

    // GET profile
    app.get("/api/user/profile", async (req, res) => {
      const email = req.user.email;
      const user = await userCollection.findOne({ email });
      res.json(user);
    });

    // PUT update profile
    app.put("/api/user/profile", async (req, res) => {
      const email = req.user.email;
      const updateData = req.body;

      delete updateData.email; // prevent email overwrite

      const result = await userCollection.findOneAndUpdate(
        { email },
        { $set: updateData },
        { returnDocument: "after" }
      );

      res.json(result.value);
    });
    // GET /donation-requests (Pending only)
    app.get("/donation-requests", async (req, res) => {
      try {
        const pendingRequests = await donationRequests
          .find({ status: "pending" })
          .toArray();

        res.json(pendingRequests); // ✅ Must return array
      } catch (error) {
        console.error("Error fetching donation requests:", error);
        res.status(500).json({ message: "Failed to fetch requests" });
      }
    });

    // GET /donation-requests/:id (For View page)
    app.get("/donation-requests/:id", async (req, res) => {
      const { id } = req.params;
      if (!ObjectId.isValid(id)) {
        return res.status(400).json({ message: "Invalid ID" });
      }
      try {
        const request = await donationRequestsCollection.findOne({
          _id: new ObjectId(id),
        });
        if (!request) {
          return res.status(404).json({ message: "Request not found" });
        }
        res.json(request);
      } catch (error) {
        res.status(500).json({ message: "Server error", error });
      }
    });

//  ===============
    //PATCH /donation-requests/:id/donate
    app.patch("/donation-requests/:id/donate", async (req, res) => {
      try {
        const id = req.params.id;
        const { donorName, donorEmail } = req.body;
        const result = await db.collection("donationRequests").updateOne(
          { _id: new ObjectId(id) },
          {
            $set: {
              status: "inprogress",
              donorName,
              donorEmail,
              donationConfirmedAt: new Date(),
            },
          }
        );
        res.json({
          message: "Donation confirmed",
          modifiedCount: result.modifiedCount,
        });
      } catch (error) {
        res.status(500).json({ message: "Failed to confirm donation" });
      }
    });

    // GET all published blogs
    app.get("/api/blogs", async (req, res) => {
      try {
        const blogs = await db
          .collection("blogs")
          .find({ status: "published" })
          .toArray();
        res.json(blogs);
      } catch (err) {
        res.status(500).json({ message: "Server error" });
      }
    });

    // GET blog by ID
    app.get("/api/blogs/:id", async (req, res) => {
      const { id } = req.params;
      try {
        const blog = await db
          .collection("blogs")
          .findOne({ _id: new ObjectId(id) });
        if (!blog) return res.status(404).json({ message: "Blog not found" });
        res.json(blog);
      } catch (err) {
        res.status(500).json({ message: "Server error" });
      }
    });

    // ============================

   
    // ✅ Get user role from DB after verifying token
    app.get("/get-user-role", async (req, res) => {
      try {
        const token = req.headers.authorization?.split(" ")[1];

        if (!token) {
          return res.status(401).json({ message: "Unauthorized" });
        }

        const decoded = await admin.auth().verifyIdToken(token);
        const email = decoded.email;

        const user = await usersCollection.findOne({ email });

        if (!user) return res.status(404).json({ message: "User not found" });

        return res.status(200).json({ role: user.role || "donor" });
      } catch (err) {
        return res.status(500).json({ message: "Internal Server Error" });
      }
    });
    app.get("/get-users", verifyAdmin, async (req, res) => {
      const { email, role } = req.body;
      const result = await userCollection.updateOne(
        { email: email },
        {
          $set: { role },
        }
      );

      res.send(result);
    });

   
    console.log("connected");
  } finally {
  }
}

run().catch(console.dir);

// Root route
app.get("/", async (req, res) => {
  res.send({ msg: "hello" });
});

app.listen(PORT, () => {
  console.log(`Server is listening on port ${PORT}`);
});

/*
1. authorization
*/
// =====================================================================================
