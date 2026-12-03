import mongoose from "mongoose";
const Schema = mongoose.Schema;

// The marriage certificate of a marriage allowance request, kept apart from
// the request so lists of requests never carry file bytes.
const marriageAllowanceFileSchema = new Schema({
    request_id: { type: Schema.Types.ObjectId, ref: "MarriageAllowance", required: true, index: true },
    filename: { type: String, trim: true },
    mime: { type: String, trim: true },
    size: { type: Number },
    data: { type: Buffer, required: true },
    uploaded_by: { type: String, trim: true },
    uploaded_at: { type: Date, default: Date.now },
});

const MarriageAllowanceFile = mongoose.model("MarriageAllowanceFile", marriageAllowanceFileSchema);
export default MarriageAllowanceFile;
