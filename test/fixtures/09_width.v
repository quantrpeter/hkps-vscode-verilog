module width_demo (
  input  [7:0] data,
  output [3:0] hi,
  output [7:0] packed
);
  wire [3:0] lo;
  assign hi = data[7:4];
  assign lo = data[3:0];
  assign packed = {hi, lo};
endmodule
